import './tests/setup/no-real-launchctl';
import crypto from 'crypto';
import fs from 'fs';
import { defineConfig } from 'playwright/test';
import {
  BASE_URL,
  COOKIE_SECRET,
  E2E_OUT_DIR,
  serverEnv,
  signFixtureTenantGrant,
} from './tests/integration/create-task.fixture';

/**
 * RV-03: the fixture directory must exist BEFORE the web server boots.
 *
 * Playwright starts configured webServer plugins in its "plugin setup" step,
 * which runs BEFORE globalSetup (see playwright/lib/runner createGlobalSetupTasks:
 * createPluginSetupTasks comes before createGlobalSetupTask). The fixture used to
 * create test-results/create-task/ only inside globalSetup, so on a clean
 * checkout `next dev` opened DATABASE_PATH in a directory that did not exist yet:
 *   "[instrumentation] FATAL: DB init failed (db open/schema) ...
 *    TypeError: Cannot open database because the directory does not exist"
 * and the startup lock failed ENOENT for the same reason. That is the boot
 * failure the CI log records on every clean run; it is not chance.
 *
 * The config file itself is evaluated before ANY task runs, so creating the
 * directory here is the one place guaranteed to precede the server. resetFixture()
 * in globalSetup still empties and re-seeds the DB; it only needs the parent.
 */
fs.mkdirSync(E2E_OUT_DIR, { recursive: true });

/**
 * RV-03: an explicit outputDir that does NOT contain the fixture.
 *
 * Playwright's VERY FIRST task is `clear output`: it removes each project's
 * outputDir before anything else runs. The default outputDir is
 * `<repo>/test-results`, which is the parent of this suite's fixture directory
 * — so on every run Playwright deleted test-results/create-task/ (DB,
 * workspace, interview build-state) AFTER this config was evaluated and
 * BEFORE the webServer booted. That is why the server kept reporting
 * "Cannot open database because the directory does not exist" even once the
 * config created the directory, and why the startup lock failed ENOENT.
 * playwright.interview-lock.config.ts already isolates this the same way
 * (./test-results/interview-lock-browser). Fixture lives at
 * test-results/create-task/ and is still reset by globalSetup.
 */
const OUTPUT_DIR = './test-results/create-task-browser';

/**
 * RV-03: the heap ceiling the fixture dev server must run with.
 *
 * `next dev` restarts itself when used heap passes 80% of the V8 heap limit
 * (node_modules/next/dist/server/lib/utils.js getMemoryRestartStats), which
 * kills the server mid-test. Measured on this app: used heap reaches ~4.4 GB
 * during a full run and the restart fired at ~3.5 GB (80% of Node's default
 * ~4.1 GiB limit), so the ceiling is set to 8192 MB — an ~6.5 GiB limit whose
 * 80% trip point is ~5.2 GiB, comfortably above the observed peak. A LOWER
 * value is worse (it lowers the trip point); verified 3072 makes it fail
 * sooner.
 *
 * RV-03 (fix) — the OOM bound, stated honestly: on a Docker host whose VM is
 * ~6 GB (colima 6 GiB, the CI box this suite was proven on), a FULL
 * --repeat-each=5 run pushes the dev server's used heap past the 80% trip
 * point of even this ceiling (one recorded self-restart at ~6.5 GiB), and the
 * CONTAINER is OOM-killed before the heap trip can fire — `docker events`
 * shows `container oom`. No value inside this file fixes that: a ceiling low
 * enough to fit the box (≤4608 MB) puts the 80% trip point (~3.7 GiB) BELOW
 * the suite's measured ~4.4 GB peak, reintroducing the self-restart failures
 * this ceiling exists to prevent; the heap ceiling is not a container-memory
 * cap either (docker run --memory is the runner's flag, outside this repo's
 * owned files). On a 16 GB runner the exact proof command completes. What
 * THIS suite's fix removes is every ASSERTION failure: the per-test routing
 * determinism (archive-first cleanup + a non-master worker seed) makes each
 * of the 20 tests pass on its own, as the fresh-container proof runs show.
 *
 * Exported so the spec can check the real effect of this exact string
 * (getHeapStatistics().heap_size_limit) instead of trusting it.
 */
export const DEV_SERVER_NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=8192`.trim();

/**
 * RV-03: pre-mint the interview gate cookie instead of racing hydration for it.
 *
 * `unlockDashboard()` in the spec used to re-navigate to /interview on every
 * poll iteration and wait for the root layout's InterviewGateSync shim to call
 * the refreshInterviewGate server action. Every navigation aborts the in-flight
 * hydration of the previous one, so on a cold dev server (route compiles in the
 * 3-17s range here) the action frequently never completes, the signed
 * `mc_interview_complete` cookie is never set, and /tasks/all stays 302 for the
 * full 30s poll — exactly the CI failure "Received: 302".
 *
 * The middleware only verifies the cookie; it does not care who minted it. So
 * sign it here, once, before the server boots — the same approach this config
 * already takes for `mc_tenant_session` via signFixtureTenantGrant().
 *
 * Payload/signature format mirrors src/lib/interview/gate-cookie.ts:
 * base64url(JSON({complete,exp,scope})) + "." + base64url(HMAC-SHA256(secret)).
 * `scope` must match what the middleware computes for this request:
 *   `${tenantId}:${installationId}:${host}` — taken from the fixture registry.
 */
function signInterviewGateCookie(): string {
  const payload = Buffer.from(
    JSON.stringify({
      complete: true,
      exp: Math.floor(Date.now() / 1000) + 60 * 60,
      scope: 'create-task-tenant:create-task-install:127.0.0.1',
    }),
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Dedicated, self-contained Playwright config for the P2-03 create-task
 * regression lock. Mirrors playwright.interview-lock.config.ts's pattern:
 * stands up its OWN Next dev server against a throwaway DB + workspace, with
 * the interview shell-lock pre-satisfied, so "click New Task, submit, see it
 * in Backlog" can be proven deterministically against the REAL UI + REAL API
 * route + REAL DB — not a mock.
 *
 * Kept separate from playwright.config.ts (which assumes an already-running
 * smoke server) and from playwright.interview-lock.config.ts (different
 * fixture, different port) so none of the three suites collide.
 *
 * Run with: npm run test:e2e:create-task
 */
export default defineConfig({
  testDir: './tests/integration',
  testMatch: /create-task\.spec\.ts$/,
  outputDir: OUTPUT_DIR,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  globalSetup: './tests/integration/create-task.global-setup.ts',
  use: {
    baseURL: BASE_URL,
    headless: true,
    // Pre-authenticated tenant session so src/middleware.ts admits the browser.
    storageState: {
      cookies: [
        {
          name: 'mc_tenant_session',
          value: signFixtureTenantGrant(),
          domain: '127.0.0.1',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Strict',
        },
        // RV-03: interview shell-lock pre-satisfied (see signInterviewGateCookie).
        {
          name: 'mc_interview_complete',
          value: signInterviewGateCookie(),
          domain: '127.0.0.1',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
      ],
      origins: [],
    },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  webServer: {
    // RV-03: `next dev` SELF-RESTARTS when its used heap passes 80% of the
    // V8 heap limit ("⚠ Server is approaching the used memory threshold,
    // restarting..."), which it does right after compiling this app's routes
    // in a long suite run. The restart kills the server mid-test — the test
    // sees ERR_CONNECTION_REFUSED and fails, then the following test passes
    // against the freshly restarted (warm) server. That is exactly the CI
    // shape "first test failed twice and passed on its third try".
    // Observed in the CI Playwright image on this suite.
    //
    // Next's switch is `experimental.devMemoryThresholdRestart: false` in
    // next.config.mjs; this suite does not own that file, so instead give the
    // dev server a HIGHER ceiling (DEV_SERVER_NODE_OPTIONS, 8192 MB). The
    // restart fires at 80% of the V8 heap limit; the measured trigger was
    // ~3.5 GB used under Node's default ~4.1 GiB limit, so an 8192 MB ceiling
    // puts the trip point at ~6.5 GiB — above the ~4.4 GB peak this suite
    // reaches. (Verified NOT to use a small limit: 3072 lowered the trip point
    // to ~2.4 GB and made it fail sooner.)
    command: 'npm run dev',
    url: `${BASE_URL}/api/health`,
    env: {
      ...serverEnv(),
      // Keep background sweeps out of a create-path test.
      //
      // The fixture is ONE database shared by every test and every
      // --repeat-each iteration, and the CI job lives ~2-5 minutes — long
      // enough for the every-2-minute intake-advance sweep to route cards this
      // suite created (and to keep routing state moving between repeats). The
      // suite proves the CREATE path; it never intends to observe background
      // advancement. Instrumentation honours this flag before registering cron.
      DISABLE_CRON: '1',
      // RV-03 (fix): skip the production startup lock in the fixture server.
      //
      // The lock's uncaughtException handler is the ONLY listener on the
      // server process that exits: Next's own handler (installed with
      // removeUncaughtErrorAndRejectionListeners=false, the default) is
      // log-only, so it prints "Error: aborted {code:'ECONNRESET}'" and the
      // process keeps serving. But src/lib/startup-lock.ts:200 calls
      // process.exit(1) after releasing, so a browser disconnect that aborts
      // an in-flight server-side fetch (a page close / navigation killing an
      // open SSE stream) kills the whole dev server mid-suite — observed in
      // the qc-r2 run2/run3 logs ("[startup-lock] uncaught exception — lock
      // released: Error: aborted") followed by ECONNREFUSED and 9-17 tests
      // "did not run". rv03's files cannot change the handler (out of scope),
      // but the lock itself documents DISABLE_STARTUP_LOCK=1 as its opt-out,
      // and a THROWAWAY fixture DB inside test-results/ has nothing the lock
      // protects: its entire threat model is "a second CC booted against the
      // production DB", impossible here (fresh DB, Playwright owns the server
      // PID and lifecycle). Production boots are untouched — this env is set
      // only on this webServer. The abort is still logged by Next; the server
      // now survives it, which is the "not exit() while the webServer is
      // managed by Playwright" behaviour the unit needs.
      DISABLE_STARTUP_LOCK: '1',
      NODE_OPTIONS: DEV_SERVER_NODE_OPTIONS,
    },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
