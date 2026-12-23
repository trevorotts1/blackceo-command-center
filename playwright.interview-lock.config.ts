import './tests/setup/no-real-launchctl';
import { defineConfig, devices } from 'playwright/test';
import { BASE_URL, PRODUCTION_MODE, serverEnv } from './tests/integration/interview-lock.fixture';

/**
 * Dedicated, self-contained Playwright config for the interview-mode shell-lock
 * E2E (WG-6 / WG-10c command-center half).
 *
 * Unlike playwright.config.ts (which assumes an already-running smoke server and
 * skips cleanly when none is up), this config starts its own Next server
 * with a controlled fixture workspace so the lock can be proven deterministically
 * in CI:
 *   • OPENCLAW_WORKSPACE_ROOT → a throwaway fixture (never ~/.openclaw), so the
 *     Node cookie-setter derives completion from a build-state WE seed.
 *   • MC_INTERVIEW_COOKIE_SECRET pinned so signer + Edge verifier agree.
 *   • A dedicated port (4123) so it never collides with the port-4000 smoke run.
 * By default it runs development mode. INTERVIEW_LOCK_PRODUCTION=1 runs a
 * prebuilt .next-interview-lock behind a loopback HTTPS fixture proxy, preserving
 * real production Secure cookies and invitation-origin validation. CI builds
 * with serverEnv() first, then uses this production mode for all cases.
 *
 * STANDARD-FIRST (AI Workforce standard-first redesign, PHASE 6b): the fixture
 * also seeds a throwaway COMPANY dir (ZERO_HUMAN_COMPANY_DIR →
 * test-results/interview-lock/company/departments.json) so the suite can prove
 * the new third state — standardPrebuild.status="done" WHILE interviewComplete
 * is still false — leaves the shell LOCKED exactly like the bare-incomplete
 * state, with the exemptions /interview, /onboarding/* and the new READ-ONLY
 * /preview surface (Option L1: the lock gains a preview exemption; it is never
 * loosened). See the "standard-first" describe block in interview-lock.spec.ts.
 *
 * Kept separate from the shared config on purpose: adding a webServer to
 * playwright.config.ts would force every integration spec to build/boot a server
 * and defeat their skip-when-not-live design. Run it with:
 *   npm run test:e2e:interview-lock
 */
export default defineConfig({
  testDir: './tests/integration',
  outputDir: './test-results/interview-lock-browser',
  // UX-A: the phone walk-through runs on the same self-contained fixture and the
  // same two phone profiles (webkit-iphone, chromium-pixel7) as the lock proof.
  // 'walkthrough-phone' is the DEC6 skeleton's filename: it shipped matching no
  // config, so it never ran. tests/unit/ws22c-integration-specs-wired.test.ts
  // pins the coverage so a new spec cannot land unwired again.
  testMatch: /interview-(?:lock|phone-walkthrough|walkthrough-phone)\.spec\.ts$/,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // Flake control in CI: a first-request `next dev` compile or a fire-and-forget
  // cookie-setter race can occasionally lose a poll. Retry twice in CI (never
  // locally, so a real regression fails fast for the author). Serial + 1 worker
  // keeps the shared fixture build-state deterministic across retries.
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  globalSetup: './tests/integration/interview-lock.global-setup.ts',
  // Mobile coverage (ILG-003): the interview shell is the surface every client
  // AI Workforce invitation opens on — phones first. The interview-lock-e2e CI
  // job selects ONE named project per matrix leg (desktop chromium, mobile
  // WebKit, Android chromium), so all three run the SAME spec files and a
  // WebKit-only or small-viewport-only lock regression (302 target, cookie
  // mint, /interview render) fails here instead of on a client's phone.
  // Default (no --project flag) runs chromium-desktop only, so local runs
  // without `npx playwright install webkit` keep working.
  projects: [
    { name: 'chromium-desktop', use: { browserName: 'chromium' } },
    {
      name: 'webkit-iphone',
      // iPhone 15: real Mobile Safari agent, touch, 390x844 viewport.
      // Needs `npx playwright install webkit`.
      use: { ...devices['iPhone 15'] },
    },
    {
      name: 'chromium-pixel7',
      // Pixel 7: real Android Chrome agent, touch, 412x915 viewport.
      // Chromium engine — no extra browser install beyond chromium.
      use: { ...devices['Pixel 7'] },
    },
  ],
  use: {
    baseURL: BASE_URL,
    headless: true,
    ignoreHTTPSErrors: PRODUCTION_MODE, // Isolated loopback fixture certificate only.
    channel: process.env.INTERVIEW_LOCK_BROWSER_CHANNEL || undefined,
    // Capture a full Playwright trace + screenshot only when a test is retried
    // after a failure, so green runs stay cheap but any CI flake/regression is
    // debuggable from the uploaded artifact.
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  webServer: {
    // `next dev -p ${PORT:-4000}` — PORT is supplied via env below.
    command: PRODUCTION_MODE ? 'node tests/integration/interview-lock.production-server.mjs' : 'npm run dev',
    url: `${BASE_URL}/api/health`,
    env: serverEnv(),
    ignoreHTTPSErrors: PRODUCTION_MODE,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
