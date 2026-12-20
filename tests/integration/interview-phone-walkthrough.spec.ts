/**
 * DEC6 UX-A — the interview says what really happens, on a real phone.
 *
 * Runs unchanged on BOTH phone profiles the repo already ships in
 * playwright.interview-lock.config.ts:
 *   • webkit-iphone    — iPhone 15 / Mobile Safari (390x844, touch)
 *   • chromium-pixel7  — Pixel 7 / Android Chrome (412x915, touch)
 * so "one walk-through per phone" is two projects over the same spec.
 *
 * Proves, against the real Next server + real Edge middleware:
 *   1. The welcome screen states the three honest lines and no longer makes
 *      the "about 12 minutes / dashboard opens as soon as you finish" promise.
 *   2. The finish (review) screen states what pressing the trigger really does
 *      — no "30 to 45 minutes" and no "we will message you when it is ready".
 *   3. A FINISHED client arriving with an expired-grace invitation is sent on
 *      to their dashboard and is never told to re-open the link.
 *
 * Fails before the UX-A copy change (the honest lines and the finished-client
 * redirect do not exist); passes after. DETERMINISM + SAFETY: the same throwaway
 * fixture workspace as the lock suite — never the operator's canonical files.
 */

import { test, expect, request } from 'playwright/test';
import fs from 'fs';
import path from 'path';
import {
  BASE_URL,
  PRODUCTION_MODE,
  BUILD_STATE_PATH,
  WORKSPACE_DIR,
  writeBuildState,
  writeDepartmentsJson,
  signFixtureTenantGrant,
} from './interview-lock.fixture';

const WELCOME_LINES = [
  '15 short questions, about 12 minutes — most of them one tap.',
  'Every answer is saved as you go on your own system, so you can close this page and come back with the same link.',
  'When you finish, building your AI workforce starts, and your dashboard shows its progress.',
];
const FINISH_LINES = [
  'Pressing this saves your final answers and starts the build right away.',
  'The build takes as long as it takes — the next page shows its live progress.',
  'You can close that page; your dashboard shows the same progress when you come back.',
];
/** The promises UX-3 says never come true. */
const OLD_FINISH_PROMISE = /30 to 45 minutes|we will message you when it is ready/i;

function authenticatedCookies() {
  return [{ name: 'mc_tenant_session', value: signFixtureTenantGrant(), url: BASE_URL, httpOnly: true, sameSite: 'Strict' as const }];
}

/** Mark both fixture gate questions answered so /interview boots into review. */
function seedGateDone(): void {
  const dir = path.join(WORKSPACE_DIR, 'company-discovery');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'gate-state.json'), JSON.stringify({ answered: ['company_name', 'industry'] }));
}

async function dismissWalkthrough(page: import('playwright/test').Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close walkthrough', exact: true });
  // The walkthrough auto-opens ~450ms after hydration on a fresh context, so
  // wait for it; a bare count() raced it on slow runners and left the overlay
  // blocking Start and failing the 44px tap-target check.
  await close.first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
  if (await close.count()) {
    await close.first().click();
    await expect(close.first()).toBeHidden();
  }
  // A phone-width page must never scroll sideways.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `horizontal overflow on ${page.viewportSize()?.width ?? '?'}px`).toBeLessThanOrEqual(1);
}

test.beforeAll(async () => {
  const probe = await request.newContext({ baseURL: BASE_URL, ignoreHTTPSErrors: PRODUCTION_MODE });
  try {
    const res = await probe.get('/api/health', { timeout: 15_000 });
    expect(res.ok(), `dev server not reachable at ${BASE_URL}/api/health`).toBeTruthy();
  } finally {
    await probe.dispose();
  }
});

test('phone welcome: three honest lines, no time or message promise', async ({ context, page }) => {
  writeBuildState(false);
  await context.clearCookies();
  await context.addCookies(authenticatedCookies());
  await page.goto(`${BASE_URL}/interview`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: "Let's set up your company" })).toBeVisible();
  // Start enables when the boot fetch lands, so the lines below are checked on
  // the settled screen, not the first server-rendered frame.
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled({ timeout: 30_000 });
  await dismissWalkthrough(page);

  for (const line of WELCOME_LINES) await expect(page.getByText(line, { exact: true })).toBeVisible();
  const welcome = page.locator('[data-walkthrough="interview-welcome"]');
  await expect(welcome).not.toContainText(/dashboard opens as soon as you finish/i);
  // No promise this page cannot keep.
  await expect(page.locator('body')).not.toContainText(OLD_FINISH_PROMISE);
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
});

test('phone finish: the build screen says what really happens', async ({ context, page }) => {
  writeBuildState(false);
  writeDepartmentsJson();
  seedGateDone();
  await context.clearCookies();
  await context.addCookies(authenticatedCookies());
  await page.goto(`${BASE_URL}/interview`, { waitUntil: 'domcontentloaded' });
  await dismissWalkthrough(page);

  // The gate is done, so the page lands on the review screen with its finish copy.
  await expect(page.getByTestId('interview-finish-lines')).toBeVisible({ timeout: 30_000 });
  for (const line of FINISH_LINES) await expect(page.getByText(line, { exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(OLD_FINISH_PROMISE);
});

test('phone finished client with a session: sent to the dashboard, never told to re-open the link', async ({ context, page }) => {
  // A finished interview whose 24h grace has passed: the session route refuses
  // the invitation with interview_already_complete — the exact LINK-10 case —
  // while the browser still holds a live session, so the dashboard is open.
  writeBuildState(true);
  const state = JSON.parse(fs.readFileSync(BUILD_STATE_PATH, 'utf8'));
  state.interviewCompletedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(BUILD_STATE_PATH, JSON.stringify(state));
  await context.clearCookies();
  try {
    await context.addCookies(authenticatedCookies());
    const ticket = signFixtureTenantGrant('enrollment');
    await page.goto(`${BASE_URL}/interview?enroll=${encodeURIComponent(ticket)}`, { waitUntil: 'domcontentloaded' });
    await dismissWalkthrough(page);
    // Carried on to the dashboard — never left on link advice.
    await expect(page).not.toHaveURL(/\/interview/, { timeout: 30_000 });
    await expect(page.locator('body')).not.toContainText(/Check your access/i);
    await expect(page.locator('body')).not.toContainText(/Re-open your private interview link/i);
  } finally {
    writeBuildState(false);
    try { fs.rmSync(path.join(WORKSPACE_DIR, 'company-discovery', 'gate-state.json'), { force: true }); } catch {}
  }
});

test('phone finished client without a session: a receipt and a dashboard button, not link advice', async ({ context, page }) => {
  // The same finished state, no session: the page must say the interview is
  // finished and offer the dashboard, never show the generic "Check your
  // access" sign-in panel as if something were wrong with the link.
  writeBuildState(true);
  const state = JSON.parse(fs.readFileSync(BUILD_STATE_PATH, 'utf8'));
  state.interviewCompletedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(BUILD_STATE_PATH, JSON.stringify(state));
  await context.clearCookies();
  try {
    const ticket = signFixtureTenantGrant('enrollment');
    await page.goto(`${BASE_URL}/interview?enroll=${encodeURIComponent(ticket)}`, { waitUntil: 'domcontentloaded' });
    await dismissWalkthrough(page);
    await expect(page.getByRole('heading', { name: 'Your interview is already finished' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Open my dashboard', exact: true })).toBeVisible();
    await expect(page.locator('body')).not.toContainText(/Check your access/i);
    await expect(page.locator('body')).not.toContainText(/Check sign-in and retry/i);
  } finally {
    writeBuildState(false);
    try { fs.rmSync(path.join(WORKSPACE_DIR, 'company-discovery', 'gate-state.json'), { force: true }); } catch {}
  }
});

/* -------------------------------------------------------------------------- */
/* K4 (DEC8) — "feels easy and not overwhelming", MEASURED on a phone         */
/* -------------------------------------------------------------------------- */

/**
 * The audit's exact gap for order K4 was "never opened on a real phone". The
 * screens cannot report "feels easy" — that is Trevor's judgement — but the
 * two objective things that make a phone interview feel hard are measurable
 * and are what this block pins on BOTH phone profiles:
 *
 *   1. Nothing scrolls sideways (a sideways-scrolling question reads as broken).
 *   2. Every control the owner must tap is at least 44x44 CSS px — the Apple
 *      HIG / Material minimum. Measured on an iPhone 15 (393x659 after Safari's
 *      chrome), the Continue button was 40px tall, the Speak button 32x32 and
 *      the banner's close X 21x21 before this fix.
 *
 * It also pins the "one question at a time, one heading" shape: a phone screen
 * that stacked the whole list is the "overwhelming" the order names.
 */

/** The 44px phone tap minimum, in CSS px, with a sub-pixel tolerance. */
const MIN_TAP = 43.5;

async function tapTargets(page: import('playwright/test').Page) {
  return page.evaluate(() => {
    const out: Array<{ label: string; w: number; h: number; visible: boolean; disabled: boolean }> = [];
    for (const el of Array.from(document.querySelectorAll('button, a[href], input, textarea, [role="button"]'))) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      const label = (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 40);
      out.push({ label, w: r.width, h: r.height, visible, disabled: (el as HTMLButtonElement).disabled === true });
    }
    return out;
  });
}

test('phone welcome: every tap target is at least 44x44 and nothing scrolls sideways', async ({ context, page }) => {
  writeBuildState(false);
  await context.clearCookies();
  await context.addCookies(authenticatedCookies());
  await page.goto(`${BASE_URL}/interview`, { waitUntil: 'domcontentloaded' });
  const start = page.getByRole('button', { name: 'Start', exact: true });
  await expect(start).toBeVisible({ timeout: 30_000 });
  await expect(start).toBeEnabled({ timeout: 30_000 });
  await dismissWalkthrough(page);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'the welcome screen must not scroll sideways on a phone').toBeLessThanOrEqual(1);

  const small = (await tapTargets(page)).filter((t) => t.visible && !t.disabled && (t.w < MIN_TAP || t.h < MIN_TAP));
  expect(small, `tap targets under 44px on the welcome screen: ${JSON.stringify(small)}`).toEqual([]);
});

test('phone question: one heading, one question, every tap target at least 44x44', async ({ context, page }) => {
  writeBuildState(false);
  writeDepartmentsJson();
  await context.clearCookies();
  await context.addCookies(authenticatedCookies());
  await page.goto(`${BASE_URL}/interview`, { waitUntil: 'domcontentloaded' });
  const start = page.getByRole('button', { name: 'Start', exact: true });
  await expect(start).toBeVisible({ timeout: 30_000 });
  await expect(start).toBeEnabled({ timeout: 30_000 });
  await dismissWalkthrough(page);
  await start.click();

  // One question on screen: exactly one heading, and it is the question.
  const headings = page.locator('h1');
  await expect(headings.first()).toBeVisible({ timeout: 30_000 });
  expect(await headings.count(), 'a phone question screen shows exactly one heading').toBe(1);
  const headingFont = await headings.first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(headingFont, 'the question must be the largest thing on the screen (>= 24px on a phone)').toBeGreaterThanOrEqual(24);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'a question must not scroll sideways on a phone').toBeLessThanOrEqual(1);

  const small = (await tapTargets(page)).filter((t) => t.visible && !t.disabled && (t.w < MIN_TAP || t.h < MIN_TAP));
  expect(small, `tap targets under 44px on the question screen: ${JSON.stringify(small)}`).toEqual([]);
});
