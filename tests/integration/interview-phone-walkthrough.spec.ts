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
