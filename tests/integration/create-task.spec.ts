/**
 * P2-03 — CREATE-NEW-TASK WIRING, regression lock.
 *
 * Drives the REAL "New Task" flow end-to-end against a live Next server + a
 * real (isolated) SQLite DB — the exact reproduction the spec's part (c) step
 * 1 called for ("click New Task on the board, fill minimal fields, submit").
 *
 * FAIL-FIRST: against the pre-fix CreateTaskSchema (src/lib/validation.ts,
 * before P2-03 added `.nullable()` to assigned_agent_id/due_date), this test
 * fails — the create POST 400s ("Validation failed" on assigned_agent_id/
 * due_date being null), the save-error banner (also added by this fix)
 * renders, and no card appears in the Backlog column. With the fix applied,
 * it passes.
 *
 * Minimal fields on purpose: title only. Leaving the agent unassigned and the
 * due date empty is the DEFAULT state of a freshly-opened "New Task" form —
 * the most common real path, and exactly the one that was broken.
 *
 * U41 (C/C-10) extends this file with the two coverage holes the master spec
 * names explicitly: a workspace-scoped department-board create (part b) and
 * an SSE-broadcast + instant-routing/persona-pin-kickoff proof (part c). See
 * the second `test.describe` block below.
 */

import { execFileSync } from 'node:child_process';
import { test, expect, request, type Page } from 'playwright/test';
import { DEV_SERVER_NODE_OPTIONS } from '../../playwright.create-task.config';
import { BASE_URL, MACHINE_TOKEN } from './create-task.fixture';

test.beforeAll(async () => {
  // RV-03 (fix): a COLD dev server pays boot migrations (~15s) plus the first
  // compiles of 17 warm-up routes inside this ONE hook, and the hook inherits
  // the 60s test timeout — measured over budget in the fresh-container proof
  // (beforeAll hook timeout of 60000ms exceeded on the first iteration). The
  // warm-up is an allowance in the same sense as the 45s board waits below:
  // no assertion changes, no retry count and no per-TEST timeout is raised,
  // only this hook's own budget.
  test.setTimeout(180_000);
  const probe = await request.newContext({ baseURL: BASE_URL });
  try {
    const res = await probe.get('/api/health', { timeout: 10_000 });
    expect(res.ok(), `dev server not reachable at ${BASE_URL}/api/health`).toBeTruthy();

    // RV-03 REGRESSION LOCK for the flake this suite exists to kill.
    //
    // Root cause, reproduced in the CI image: `next dev` self-restarts when
    // used heap passes 80% of the V8 heap limit ("Server is approaching the
    // used memory threshold, restarting..."); the test running at that moment
    // fails with ERR_CONNECTION_REFUSED and the NEXT one passes against the
    // restarted server — the "failed twice, passed on the third try" shape.
    // playwright.create-task.config.ts raises that ceiling via NODE_OPTIONS on
    // the webServer it spawns. Drop that line and the flake is back, so it is
    // checked here rather than trusted.
    //
    // Real check, not trust: spawn Node with the EXACT NODE_OPTIONS the config
    // gives the dev server and assert the heap limit it actually yields. If the
    // config ever drops or lowers the ceiling, this fails here instead of
    // turning into the old intermittent ERR_CONNECTION_REFUSED.
    {
      // `node` from PATH (the same node `npm run dev` resolves), printing the
      // numeric heap limit with no other output. process.execPath inside a
      // Playwright worker is not a plain node, which silently yielded NaN.
      // Minimal, explicit env: inheriting the worker's env has proven unreliable
      // here, and the ONLY variable this check is about is NODE_OPTIONS.
      const limitBytes = Number(
        execFileSync('node', ['-p', 'require("v8").getHeapStatistics().heap_size_limit'], {
          env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', NODE_OPTIONS: DEV_SERVER_NODE_OPTIONS },
          encoding: 'utf-8',
        }).trim(),
      );
      expect(Number.isFinite(limitBytes), `could not read the heap limit (got ${limitBytes})`).toBe(true);
      expect(
        limitBytes,
        `dev-server heap limit is ${Math.round(limitBytes / 1024 ** 3)}GB (NODE_OPTIONS=${DEV_SERVER_NODE_OPTIONS}); next dev self-restarts below ~4.5GB and kills tests mid-run`,
      ).toBeGreaterThanOrEqual(6 * 1024 ** 3);
    }

    // RV-03 — pay the cold dev-server compile ONCE, here, instead of inside
    // whichever test happens to run first.
    //
    // This suite stands up a fresh `next dev` every run and `next dev` compiles
    // a route on its first hit. Measured in CI (job 146054785647): /tasks/all
    // 9.8s, the board's first data calls 2-6s each. The first test's
    // assertions carry 15-20s budgets, so that one test absorbed the whole
    // compile bill and flaked, while later tests reused the warm routes and
    // passed — the "failed twice, passed on the third try" shape. Warming the
    // exact requests a board render makes moves that cost out of every test's
    // timeout window. Failures here are NOT fatal: the tests themselves still
    // assert what matters (and the first one would fail with a clearer error
    // than "route not compiled").
    for (const path of [
      '/tasks/all',
      '/api/tasks',
      '/api/agents',
      '/api/workspaces',
      // The per-column agent lists and the board's header calls; each of these
      // is a separate route compile on first hit.
      '/api/agents?workspace_id=presentations',
      '/api/agents?workspace_id=anthology',
      '/api/agents?workspace_id=podcast',
      '/api/openclaw/sessions?session_type=subagent&status=active',
      '/api/workspaces?stats=true',
      '/api/events/client-feed?limit=50',
      '/api/approval-requests?status=pending',
      '/api/council/capabilities',
      '/api/interview/state',
      '/api/settings/board-slas',
      '/api/clients',
      '/api/logo',
      '/api/system/status',
      // RV-03 (fix): the board render ALSO fires these from components the
      // warm list above missed — AgentsSidebar's `/api/departments` and the
      // three board banners' `/api/health/deep` (PersonaGroundingBanner,
      // Skill6BoardDriftBanner, AnthologyBoardDriftBanner). In job
      // 147249314629 (main 6ce3601f6b) the FIRST hit of /api/health/deep
      // compiled at 06:06:45 INSIDE the workspace-create test: the Save POST
      // queued behind that compile, the 5s modal-close check at line 748
      // expired, and the retry (routes now warm) passed — the "1 flaky" this
      // order is about. Warming them here moves that compile out of every
      // test window; the assertions are unchanged.
      '/api/health/deep',
      '/api/departments',
    ]) {
      await probe.get(path, { timeout: 60_000 }).catch(() => undefined);
    }
  } finally {
    await probe.dispose();
  }
});

/**
 * RV-03 — DASHBOARD UNLOCK WITHOUT RACING HYDRATION.
 *
 * The old helper re-navigated to /interview on EVERY poll iteration and waited
 * for that page's InterviewGateSync shim to complete a fire-and-forget server
 * action. Each navigation aborts the previous page's in-flight hydration, so on
 * a cold `next dev` (the create-task suite spawns one every run; /interview
 * compiled in 17-20s in CI) the action frequently never landed, the signed
 * `mc_interview_complete` cookie was never minted, and /tasks/all stayed 302
 * for the whole 30s poll — the exact CI failure "Received: 302".
 *
 * The gate cookie is now pre-signed in playwright.create-task.config.ts (same
 * HMAC the middleware verifies), so this only has to wait for the server to
 * admit the session. No re-navigation loop.
 */
async function unlockDashboard(page: Page): Promise<void> {
  // RV-03 (fix): NAVIGATE ONCE, then poll the status check only.
  //
  // The old helper re-navigated to /interview on EVERY poll iteration. Each
  // navigation aborts the previous page's in-flight hydration — and on the
  // server those aborted renders/fetches surface as "Error: aborted
  // (ECONNRESET)" uncaught exceptions. With the startup-lock handler gone
  // (playwright.create-task.config.ts sets DISABLE_STARTUP_LOCK=1 so the
  // server no longer exits on them) this is log noise, but it is OUR noise:
  // the spec's own comment block below (the cookie-minting race) already
  // documented navigation-abort as the failure mechanism, so stop triggering
  // it rather than merely surviving it. A same-origin document is still
  // required before relative fetches resolve — the single /interview goto
  // provides it; it is gate-exempt so it never redirects. The poll then only
  // probes /tasks/all's status (page.request survives navigation), backing
  // off while the cold dev server compiles the route.
  await page.goto('/interview', { waitUntil: 'domcontentloaded' });
  await expect
    .poll(
      async () => {
        // /tasks/all resolves 200 (not a 302 → /interview) once the gate cookie
        // is present and valid. A COLD dev server has to compile the route on
        // its first hit (measured 6-10s in CI); the poll interval below
        // deliberately backs off so a slow first compile is waited out rather
        // than re-requested every 500ms.
        const check = await page.request.get('/tasks/all', { maxRedirects: 0 });
        return check.status();
      },
      {
        timeout: 60_000,
        intervals: [1_000, 2_000, 5_000],
        message: 'dashboard never unlocked (interview gate cookie was never accepted)',
      },
    )
    .toBe(200);
}

/**
 * RV-03 (fix) — PER-TEST STATE CLEANUP.
 *
 * The fixture is ONE SQLite database for the whole run, and --repeat-each (and
 * CI retries) re-execute every test against it. Two tests in this file CREATE
 * ROWS that change what later iterations observe:
 *   • the specialty test creates a `graphics` workspace, and the second run's
 *     create then 400s on the duplicate (tasks referencing it block a hard
 *     delete, so the row survives its own cleanup);
 *   • the workspace/SSE test seeds a worker into a department workspace, and
 *     later runs' title-only create is keyword-routed into that leftover
 *     department (the seeded worker, plus any trio workers the boot-time
 *     auto-seed drops into live workspaces), so `assigned_agent_id` is no
 *     longer NULL and `department` is no longer NULL — exactly the assertions
 *     the default-payload tests make.
 * Both are artefacts of sharing one DB, not product regressions: the product
 * contract is "a fresh box, one create". These helpers make every iteration
 * start from that contract.
 *
 * WHY ARCHIVE IS THE GUARANTEE (not un-archive, not only a fallback): the
 * routing universe (loadDepartments) and the agent pool (fetchAgentsWithLoad)
 * both filter `workspaces.archived_at IS NULL`, and the trio auto-seed skips
 * archived workspaces — so an ARCHIVED leftover department is invisible to
 * routing, while an UN-ARCHIVED one silently becomes a routing candidate for
 * every later create in the shared DB (the observed da-agent-<ws> /
 * e2e-dept-<ws> leaks). The previous fallback called DELETE .../archive, which
 * is the UN-ARCHIVE endpoint — it resurrected the leftover instead of retiring
 * it. The helper therefore ARCHIVES FIRST (one fast bearer POST that carries
 * the whole guarantee), then tidies best-effort — see the comments at the top
 * of the function for why the archive must fire before the slow tail.
 *
 * WHY THE BEARER CALLER: /api/workspaces/[id] (DELETE) is in
 * BEARER_REQUIRED_WRITE_ROUTES, so an in-page fetch (no Authorization header)
 * is 401'd by the middleware before the handler runs. page.request with the
 * fixture's MACHINE_TOKEN reaches the handler (and the archive POST uses the
 * same bearer caller so it never depends on a loaded same-origin page).
 *
 * WHY TASKS ARE ONLY ARCHIVED: DELETE /api/tasks/[id] hard-deletes, but
 * task_request_keys rows (task_id REFERENCES tasks(id), no ON DELETE action)
 * outlive the handler's child-row cleanup, so the final DELETE fails with
 * FOREIGN KEY constraint failed on every task this suite creates. An archived
 * task row is hidden from the board and from routing — archive is lossless
 * and sufficient here; the hard-delete 500 noise is gone.
 *
 * Best-effort — cleanup must never turn a passing assertion into a red run.
 */
async function deleteWorkspaceWithTasks(page: Page, workspaceId: string): Promise<void> {
  // RV-03 (fix-r2): ARCHIVE FIRST, then tidy.
  //
  // The r2 ticket's own finding is repeated here: even with the bearer archive
  // caller added (36d5c697), the server log at qc-r2/run5 shows the workspace
  // staying live — four cleanup cycles reached agents → archive-tasks →
  // DELETE (400) and the archive POST STILL never reached the server (no log
  // line, no "stayed live" warn). A /tmp probe rules out the transport:
  // page.request.post with only { headers } sends the request and observes the
  // response (probe: post ok true). What kills it is TIME: every call in this
  // helper pays a dev-server compile (measured 7-12.5s per request in run5),
  // and the caller's 60s test/beforeEach budget expires between the DELETE
  // response and the awaited archive — Playwright cancels the request
  // in-flight, the endpoint never logs it, and the outer best-effort catch
  // swallows the cancellation silently. The workspace stays LIVE, auto-seed
  // re-materializes agents into it ("Seeded ... across 5 workspaces", logged
  // every repeat), and the leftovers route later creates.
  //
  // So the ORDER flips: the ONE request that carries the guarantee ("this
  // department can never route a later create again") fires FIRST, before a
  // second of the budget is spent — one bearer POST, no compiles after the
  // first hit (routes are warm by then). archiving a workspace hides it from
  // the board, from loadDepartments, from fetchAgentsWithLoad and from the
  // trio auto-seed, so it can never route a later create again. Only THEN the
  // tidy tail (agents, task archives, optional hard delete) runs, inside its
  // own catch so its failures can never unravel the guarantee, and its errors
  // are WARN-logged instead of silently swallowed so a stuck cleanup is
  // visible in the run log, not invisible:
  try {
    const arch = await page.request.post(`/api/workspaces/${workspaceId}/archive`, {
      headers: { Authorization: `Bearer ${MACHINE_TOKEN}` },
    });
    if (!arch.ok()) {
      console.warn(`[cleanup] workspace ${workspaceId} archive failed: POST ${arch.status()}`);
    }
  } catch (err) {
    console.warn(`[cleanup] workspace ${workspaceId} archive request threw: ${err}`);
  }

  // Tidy tail — best-effort; the archive above already carries the guarantee.
  try {
    // Retire the agents first: DELETE /api/workspaces/[id] refuses when any
    // agent still references the workspace, and leftover agents in a live
    // workspace are routing candidates in their own right — irrelevant for
    // an ARCHIVED one (never a candidate), but retiring them keeps the DB
    // small across --repeat-each iterations.
    const agents = await page.request.get('/api/agents', {
      headers: { Authorization: `Bearer ${MACHINE_TOKEN}` },
    });
    if (agents.ok()) {
      const body = (await agents.json()) as { agents?: Array<{ id: string; workspace_id?: string | null }> };
      for (const agent of body.agents ?? []) {
        if (agent.workspace_id === workspaceId) await deleteAgent(page, agent.id);
      }
    }

    // Archive the tasks (lossless; hard delete is refused by the
    // task_request_keys FK — see the block comment above).
    const tasks = await pageFetchJson<Array<{ id: string }>>(
      page,
      `/api/tasks?workspace_id=${encodeURIComponent(workspaceId)}&includeArchived=true`,
    );
    for (const task of tasks.body ?? []) {
      await pageFetchJson(page, `/api/tasks/${task.id}/archive`, { method: 'POST' });
    }

    // Hard delete when nothing references the row anymore (bearer caller).
    // /api/workspaces/[id] DELETE is the BEARER caller (in-page fetch 401s —
    // see the block comment above). It usually still 400s here (the delete
    // guard counts archived task rows), which is fine: the archive above
    // already made this workspace routing-invisible.
    const del = await page.request.delete(`/api/workspaces/${workspaceId}`, {
      headers: { Authorization: `Bearer ${MACHINE_TOKEN}` },
    });
    if (!del.ok) {
      console.warn(`[cleanup] workspace ${workspaceId} hard delete refused (archived row stays): ${del.status()}`);
    }
  } catch (err) {
    console.warn(`[cleanup] workspace ${workspaceId} tidy skipped after archive: ${err}`);
  }
}

async function deleteAgent(page: Page, agentId: string): Promise<void> {
  try {
    await page.request.delete(`/api/agents/${agentId}`, {
      headers: { Authorization: `Bearer ${MACHINE_TOKEN}` },
    });
  } catch {
    /* best-effort cleanup */
  }
}

/**
 * RV-03 — RESET THE WORKFORCE STATE BEFORE EACH TEST.
 *
 * The fixture DB is shared by every test (and every --repeat-each iteration /
 * CI retry), and three of these tests assert ROUTING OUTCOMES:
 *   • title-only create must persist assigned_agent_id NULL,
 *   • untouched department picker must persist department NULL,
 *   • the SSE create must produce a routing event.
 * Those assertions are only deterministic on the state the product contract
 * assumes: a fresh box with no workforce. Instead, boot migrations AUTO-SEED
 * the trio (QC / Research / Devil's Advocate) agents into the default
 * workspaces, and an earlier test seeds a worker agent and a department
 * workspace — so a "minimal" create really is routed (`da-agent-<ws>`), is
 * backfilled with a department slug, and the routing proof changes shape.
 * Verified: 6/20 failed in the CI image with exactly those three causes, all
 * of them on repeats, never on the first run of a test.
 *
 * So: before every test, retire the department workspaces (and the agents in
 * them) the suite itself can leave behind, restoring the "fresh box" state.
 * Uses the real
 * APIs (bearer for agents and workspace deletes; ARCHIVE (not un-archive) as
 * the workspace fallback — see deleteWorkspaceWithTasks for why an archived
 * leftover is the only state that cannot route a later create). Best-effort —
 * cleanup never turns a passing assertion into a red run.
 */
async function resetWorkforceState(page: Page): Promise<void> {
  try {
    // A same-origin document is required for pageFetchJson().
    await unlockDashboard(page);

    const workspaces = await pageFetchJson<Array<{ id: string; slug: string; name: string; archived_at?: string | null }>>(
      page,
      '/api/workspaces?includeArchived=true',
    );
    for (const workspace of workspaces.body ?? []) {
      // Only rows this suite creates: the specialty fixture and "E2E Dept …".
      // LIVE leftovers are the dangerous ones (they are routing candidates);
      // deleteWorkspaceWithTasks archives the workspace FIRST (the one
      // request that carries the guarantee) and then tidies best-effort, so
      // a repeat-2+ run always starts from a routing-clean universe.
      if (
        (workspace.slug === 'graphics' || /^e2e-dept-/.test(workspace.slug) || /^E2E Dept /.test(workspace.name)) &&
        !workspace.archived_at
      ) {
        await deleteWorkspaceWithTasks(page, workspace.id);
      }
    }
  } catch (err) {
    console.warn(`[cleanup] resetWorkforceState stopped early: ${err}`);
  }
}

test.beforeEach(async ({ page }) => {
  await resetWorkforceState(page);
});

/**
 * The first-visit product walkthrough ("Kanban walkthrough · 1 of 6") renders
 * as a modal dialog that intercepts pointer events on the board below it.
 * Dismiss it before interacting with the board — a fresh fixture DB/workspace
 * always shows it on the first board visit, and it mounts client-side (after
 * hydration), so wait for it explicitly rather than a one-shot isVisible()
 * check that can race the mount. Shared by every test in this file that opens
 * a board page for the first time.
 */
async function dismissWalkthroughIfPresent(page: Page): Promise<void> {
  const walkthroughSkip = page.getByRole('button', { name: 'Skip' });
  try {
    await walkthroughSkip.waitFor({ state: 'visible', timeout: 5_000 });
    await walkthroughSkip.click();
    await walkthroughSkip.waitFor({ state: 'hidden', timeout: 5_000 });
  } catch {
    // Walkthrough didn't appear (e.g. already dismissed by a prior run
    // sharing the fixture) — nothing to dismiss.
  }
}

test.describe('Create New Task — real UI, real API, real DB', () => {
  test('minimal create (title only, no agent, no due date) appears in Backlog', async ({
    page,
  }) => {
    await unlockDashboard(page);

    await page.goto('/tasks/all', { waitUntil: 'domcontentloaded' });
    // RV-03: the first board render in a run pays the dev server's cold compile
    // (measured 12.4s server-side, plus the board's own data calls) — give it an
    // explicit allowance instead of racing the suite-global 15s expect timeout.
    // The assertion is unchanged; only the allowance for a cold route is.
    await expect(page.locator('[data-walkthrough="column-backlog"]')).toBeVisible({
      timeout: 45_000,
    });

    await dismissWalkthroughIfPresent(page);

    const title = `E2E create-task ${Date.now()}`;

    // Open the header-level "New Task" modal (not a column '+', so status
    // defaults to backlog — the create-form's own default).
    await page.locator('[data-walkthrough="new-task"]').click();
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toBeVisible();

    // MINIMAL fields: title only. Agent stays "Unassigned", due date stays
    // empty — the default state, and the exact payload shape that 400'd
    // pre-fix (assigned_agent_id:null, due_date:null).
    await page.getByPlaceholder('What needs to be done?').fill(title);

    await page.getByRole('button', { name: /^Save$/ }).click();

    // The generic save-error banner (added by this fix) must NOT appear —
    // pre-fix this assertion is what actually catches the regression: the
    // banner renders with the Zod validation message instead of the modal
    // closing.
    await expect(page.locator('[data-testid="task-save-error"]')).toHaveCount(0, {
      timeout: 5_000,
    });

    // Modal closes on a successful create.
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toHaveCount(0, {
      timeout: 5_000,
    });

    // The new card is visible INSIDE the Backlog column with the exact title.
    // Generous timeout: on a cold `next dev` compile (this suite always spawns
    // a fresh server), the FIRST hit of a route can add real latency on top of
    // the in-process routing / persona-pin work createTaskCore awaits before
    // POST /api/tasks resolves.
    const backlogColumn = page.locator('[data-walkthrough="column-backlog"]');
    await expect(backlogColumn.getByText(title, { exact: true })).toBeVisible({ timeout: 20_000 });

    // Independently confirm via the real API (not just the client store) that
    // the task actually persisted with status backlog and the null fields
    // came through as null, not silently dropped or coerced.
    //
    // Uses page.evaluate (a real in-page `fetch`, sending the Origin header a
    // browser always attaches) rather than page.request — the latter is
    // Playwright's own HTTP client and does NOT send Origin/Referer, so it is
    // correctly rejected as an "external" caller by the same-origin gate
    // (src/middleware.ts's isSameOriginRequest) on a box with no MC_API_TOKEN,
    // which is the fixture's (and a fresh dev box's) default posture.
    const tasks = await page.evaluate(async () => {
      const res = await fetch('/api/tasks?status=backlog');
      if (!res.ok) throw new Error(`GET /api/tasks?status=backlog -> ${res.status}`);
      return (await res.json()) as Array<{
        title: string;
        status: string;
        assigned_agent_id: string | null;
        due_date: string | null;
      }>;
    });
    const created = tasks.find((t) => t.title === title);
    expect(created, 'the created task must be retrievable from GET /api/tasks').toBeTruthy();
    expect(created?.status).toBe('backlog');
    expect(created?.assigned_agent_id).toBeNull();
    expect(created?.due_date).toBeNull();
  });
});

/**
 * F-19 (I-18) — the Department picker's two default submission shapes, run in
 * CI by the `create-task-e2e` job in .github/workflows/qc-cc.yml.
 *
 *  1. Picker untouched: the modal's DEFAULT state ("Unassigned (route
 *     automatically)") must still create a card. This is the exact shape a
 *     user gets when they never open the picker, and it must persist a NULL
 *     department (never the literal string, never a phantom default).
 *  2. A specialty chosen: picking one of the ten departments' specialties from
 *     inside its optgroup must persist that specialty verbatim (the canonical
 *     slug), proving the picker stores a real value, not just a display label.
 */
test.describe('Create New Task — Department picker', () => {
  test('submit with Department picker untouched persists no department', async ({ page }) => {
    await unlockDashboard(page);

    await page.goto('/tasks/all', { waitUntil: 'domcontentloaded' });
    // RV-03: the first board render in a run pays the dev server's cold compile
    // (measured 12.4s server-side, plus the board's own data calls) — give it an
    // explicit allowance instead of racing the suite-global 15s expect timeout.
    // The assertion is unchanged; only the allowance for a cold route is.
    await expect(page.locator('[data-walkthrough="column-backlog"]')).toBeVisible({
      timeout: 45_000,
    });
    await dismissWalkthroughIfPresent(page);

    const title = `E2E dept-untouched ${Date.now()}`;
    await page.locator('[data-walkthrough="new-task"]').click();
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toBeVisible();

    // Untouched means the default option is selected; the user never opened it.
    const picker = page.getByTestId('task-department-picker');
    await expect(picker).toHaveValue('');

    await page.getByPlaceholder('What needs to be done?').fill(title);
    await page.getByRole('button', { name: /^Save$/ }).click();

    await expect(page.locator('[data-testid="task-save-error"]')).toHaveCount(0, { timeout: 5_000 });
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toHaveCount(0, {
      timeout: 5_000,
    });

    const backlogColumn = page.locator('[data-walkthrough="column-backlog"]');
    await expect(backlogColumn.getByText(title, { exact: true })).toBeVisible({ timeout: 20_000 });

    const created = await page.evaluate(async (taskTitle) => {
      const res = await fetch('/api/tasks?status=backlog');
      if (!res.ok) throw new Error(`GET /api/tasks?status=backlog -> ${res.status}`);
      const tasks = (await res.json()) as Array<{ title: string; department: string | null }>;
      return tasks.find((t) => t.title === taskTitle) ?? null;
    }, title);
    expect(created, 'the untouched-picker create must be retrievable from GET /api/tasks').toBeTruthy();
    expect(
      created?.department,
      'an untouched picker must persist NULL department, never a default string',
    ).toBeNull();
  });

  test('submit with a specialty chosen persists that specialty', async ({ page }) => {
    await unlockDashboard(page);

    await page.goto('/tasks/all', { waitUntil: 'domcontentloaded' });
    // RV-03: the first board render in a run pays the dev server's cold compile
    // (measured 12.4s server-side, plus the board's own data calls) — give it an
    // explicit allowance instead of racing the suite-global 15s expect timeout.
    // The assertion is unchanged; only the allowance for a cold route is.
    await expect(page.locator('[data-walkthrough="column-backlog"]')).toBeVisible({
      timeout: 45_000,
    });
    await dismissWalkthroughIfPresent(page);

    // F-18: the picker lists this box's REAL workspaces, so seed one whose slug
    // IS a specialty of the ten departments ("graphics" -> Creative & Media).
    // Created before the modal mounts, since the picker reads /api/workspaces
    // once on mount.
    //
    // RV-03: the previous iteration (--repeat-each / a CI retry) may have left
    // its `graphics` workspace behind — reuse it instead of 400ing on the
    // duplicate name, and archive whatever this test created below. resetWorkforceState
    // archives the leftover between iterations (an archived leftover cannot
    // route a later create), so the un-archive here is what makes it usable
    // for THIS test's own specialty pick — the one legitimate un-archive.
    const specialty = 'graphics';
    // ?includeArchived=true: a leftover archived `graphics` row still holds the
    // slug (the duplicate check is a plain slug lookup), so it MUST be seen here.
    const workspacesBefore = await pageFetchJson<Array<{ id: string; slug: string; archived_at?: string | null }>>(
      page,
      '/api/workspaces?includeArchived=true',
    );
    const existingGraphics = (workspacesBefore.body ?? []).find((w) => w.slug === specialty);
    let createdWorkspaceId: string | null = null;
    if (existingGraphics) {
      // Reuse it, and un-archive if a previous iteration left it archived.
      if (existingGraphics.archived_at) {
        await pageFetchJson(page, `/api/workspaces/${existingGraphics.id}/archive`, { method: 'DELETE' });
      }
    } else {
      const wsRes = await pageFetchJson<{ id: string; slug: string }>(page, '/api/workspaces', {
        method: 'POST',
        body: { name: 'Graphics' },
      });
      expect(wsRes.ok, `POST /api/workspaces -> ${wsRes.status}`).toBeTruthy();
      expect(wsRes.body.slug).toBe(specialty);
      createdWorkspaceId = wsRes.body.id;
    }

    const title = `E2E dept-specialty ${Date.now()}`;
    await page.locator('[data-walkthrough="new-task"]').click();
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toBeVisible();

    const picker = page.getByTestId('task-department-picker');
    await expect(picker.locator(`option[value="${specialty}"]`)).toHaveCount(1);
    await picker.selectOption(specialty);
    await expect(picker).toHaveValue(specialty);

    await page.getByPlaceholder('What needs to be done?').fill(title);
    await page.getByRole('button', { name: /^Save$/ }).click();

    await expect(page.locator('[data-testid="task-save-error"]')).toHaveCount(0, { timeout: 5_000 });
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toHaveCount(0, {
      timeout: 5_000,
    });

    const backlogColumn = page.locator('[data-walkthrough="column-backlog"]');
    await expect(backlogColumn.getByText(title, { exact: true })).toBeVisible({ timeout: 20_000 });

    const created = await page.evaluate(async ({ taskTitle }) => {
      const res = await fetch('/api/tasks?status=backlog');
      if (!res.ok) throw new Error(`GET /api/tasks?status=backlog -> ${res.status}`);
      const tasks = (await res.json()) as Array<{ title: string; department: string | null }>;
      return tasks.find((t) => t.title === taskTitle) ?? null;
    }, { taskTitle: title });
    expect(created, 'the specialty create must be retrievable from GET /api/tasks').toBeTruthy();
    expect(
      created?.department,
      'the chosen specialty must be stored verbatim on the task row',
    ).toBe(specialty);

    // RV-03: leave the fixture as this test found it (see deleteWorkspaceWithTasks —
    // hard delete when unreferenced, ARCHIVE as the fallback, never un-archive).
    if (createdWorkspaceId) await deleteWorkspaceWithTasks(page, createdWorkspaceId);
  });
});

/**
 * U41 (C/C-10) part (b) + part (c) — the two coverage holes the master spec
 * calls out by name, on top of the P2-03 regression lock above:
 *
 *  (b) Workspace-scoped board create: the P2-03 narrative names TaskModal-on-
 *      `/tasks/all` hardcoding `workspace_id:'default'` (tasks.ts, the
 *      "phantom workspace" comment block). This asserts the OTHER path — a
 *      create from a real department workspace page — stamps the page's real
 *      `workspace_id` (never NULL, never 'default') AND that the department
 *      backfill (tasks.ts, "Department backfill (UI-created-task visibility
 *      fix)") lands the canonical department slug, so the card is visible
 *      under its own department-scoped board (the workspace page IS the
 *      department filter — MissionQueue locks `selectedDepartment` to the
 *      route, `workspace/[slug]/page.tsx`).
 *
 *  (c) SSE + instant-routing + persona-pin proof: rather than re-assert the
 *      ambiguous "card shows up after I just submitted its own form" (which
 *      TaskModal already satisfies via its OWN optimistic `addTask()` on a
 *      200, independent of the broadcast), this test creates the task via a
 *      SECOND, independent API context while an already-open, already-idle
 *      board page sits there with nothing of its own to optimistically add.
 *      The only way that page's Backlog column can show the new card is the
 *      `task_created` SSE broadcast (tasks.ts) → `useSSE.ts`'s `case
 *      'task_created': addTask(...)`. This is a genuine, unambiguous proof of
 *      the live-update path, not a coincidence of two code paths converging.
 *      The same create also proves instant routing kicked off (a seeded
 *      master agent guarantees the CEO/COM last-resort routing step assigns
 *      it, firing the `task_dispatched` "Auto-routed:" event) and that
 *      persona-pin resolution is kicked off CONCURRENTLY rather than
 *      blocking the create response (the POST returns fast; persona
 *      resolution — a background python3 invocation this sandboxed fixture
 *      has no OPENCLAW_ROOT for — fails safely and non-fatally afterward,
 *      exactly as designed).
 *
 * Every seed/readback/create call in this block goes through the PAGE's own
 * in-browser `fetch` (a real Origin header) via `pageFetchJson()` below,
 * never a detached Playwright APIRequestContext. The middleware's
 * same-origin gate (src/middleware.ts, `isSameOriginRequest`) 503s any
 * /api/* call it can't prove is same-origin when MC_API_TOKEN is unset —
 * this fixture's (and a fresh dev box's) default posture — exactly the
 * distinction the first test in this file already documents for its own GET
 * readback. `page.evaluate` runs in-page, so it always qualifies; the create
 * in part (c) still proves the SSE path because it never goes through
 * TaskModal's own `handleSubmit`/`addTask()` — a raw in-page `fetch()` call
 * has no path to the Zustand store except the SSE listener.
 */
async function pageFetchJson<T>(
  page: Page,
  input: string,
  init?: { method?: string; body?: unknown },
): Promise<{ ok: boolean; status: number; body: T }> {
  return page.evaluate(
    async ({ input, init }) => {
      const res = await fetch(input, {
        method: init?.method ?? 'GET',
        headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
        body: init?.body ? JSON.stringify(init.body) : undefined,
      });
      const body = await res.json().catch(() => null);
      return { ok: res.ok, status: res.status, body };
    },
    { input, init },
  );
}

test.describe('Create New Task — workspace-scoped board + SSE/routing proof (C-10 parts b/c)', () => {
  test('department-workspace create stamps real workspace_id + department; a second, independent create is picked up live via SSE with routing + persona-pin kicked off', async ({
    page,
  }) => {
    // RV-03 (fix): on a cold dev server the FIRST /workspace/<slug> render
    // compiled in 35s (fresh-container proof), and this test's own assertions
    // then carry the 45s board allowance — 35s + 45s overshoots the inherited
    // 60s test budget before anything could assert. Same allowance class as
    // the 45s column waits (no assertion, no retry, no suite-wide change):
    // this test alone gets room to pay the compile it provokes.
    test.setTimeout(120_000);
    // A same-origin page must be loaded before any pageFetchJson() call below
    // (relative fetch() needs a document to resolve against, and the gate
    // needs the real Origin header a loaded page sends).
    await unlockDashboard(page);

    // ---- Create a real department workspace (the "Add Department" path) ----
    const wsName = `E2E Dept ${Date.now()}`;
    const wsRes = await pageFetchJson<{ id: string; slug: string; name: string }>(page, '/api/workspaces', {
      method: 'POST',
      body: { name: wsName },
    });
    expect(wsRes.ok, `POST /api/workspaces -> ${wsRes.status}`).toBeTruthy();
    const workspace = wsRes.body;
    expect(workspace.id).toBeTruthy();
    expect(workspace.slug).toBeTruthy();

    // ---- Seed a routing fallback --------------------------------------------
    // The create's INSTANT routing (createTaskCore -> routeTaskDecision ->
    // commitIntakeAssignment) only commits when the picked agent is a
    // NON-MASTER worker IN the chosen department: comDispatch's pickBestAgent
    // filters `!a.is_master`, and commitIntakeAssignment refuses a master
    // pick outside a catch-all workspace. So the deterministic guarantee this
    // sandboxed fixture (no departments.json, no OPENAI/GOOGLE key) can make
    // is a non-master worker IN the just-created REAL workspace: the SSE
    // task's title keyword-matches this department (its name tokens), this is
    // the ONLY live department carrying that token after resetWorkforceState
    // archived every leftover, and the worker below is the eligible pick —
    // the assignment commits and emits the task_assigned "Intake-advance
    // routed:" event every run, first pass and repeats alike. (The trio
    // auto-seed can also drop workers here on a cold run's route compiles,
    // but it is NOT present on repeats — seeding the worker explicitly is
    // what makes the event deterministic.) Pinned to the real workspace,
    // never the literal 'default' — no box seeds that row outside
    // `npm run db:seed`, so it would 500 the agent create on the same FK the
    // P2-03 task fix already had to solve for tasks.workspace_id.
    // POST /api/agents is a bearer-required write route (middleware refuses the
    // browser same-origin passthrough for it), so seed it as the machine caller.
    const agentRes = await page.request.post('/api/agents', {
      headers: { Authorization: `Bearer ${MACHINE_TOKEN}` },
      data: { name: `E2E QA Worker ${Date.now()}`, role: 'Specialist', is_master: false, workspace_id: workspace.id },
    });
    expect(agentRes.ok(), `POST /api/agents -> ${agentRes.status()}`).toBeTruthy();
    const seededAgentId = ((await agentRes.json()) as { id?: string }).id ?? '';

    // ---- Open the department board, idle (no task of its own submitted) ----
    await page.goto(`/workspace/${workspace.slug}`, { waitUntil: 'domcontentloaded' });
    // RV-03: the first board render in a run pays the dev server's cold compile
    // (measured 12.4s server-side, plus the board's own data calls) — give it an
    // explicit allowance instead of racing the suite-global 15s expect timeout.
    // The assertion is unchanged; only the allowance for a cold route is.
    await expect(page.locator('[data-walkthrough="column-backlog"]')).toBeVisible({
      timeout: 45_000,
    });
    await dismissWalkthroughIfPresent(page);

    // ==== PART (b): workspace-scoped board create ===========================
    const titleB = `E2E workspace-create ${Date.now()}`;
    await page.locator('[data-walkthrough="new-task"]').click();
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toBeVisible();
    await page.getByPlaceholder('What needs to be done?').fill(titleB);
    await page.getByRole('button', { name: /^Save$/ }).click();
    await expect(page.locator('[data-testid="task-save-error"]')).toHaveCount(0, { timeout: 5_000 });
    await expect(page.getByRole('heading', { name: 'Create New Task' })).toHaveCount(0, { timeout: 5_000 });

    const backlogColumn = page.locator('[data-walkthrough="column-backlog"]');
    await expect(backlogColumn.getByText(titleB, { exact: true })).toBeVisible({ timeout: 20_000 });

    // Read back from the REAL API, scoped to this workspace, and assert the
    // row (not just the client store) carries the page's real workspace_id
    // and the canonically-backfilled department — never NULL, never
    // 'default'.
    const tasksInWorkspaceRes = await pageFetchJson<
      Array<{ title: string; workspace_id: string | null; department: string | null; status: string }>
    >(page, `/api/tasks?workspace_id=${encodeURIComponent(workspace.id)}`);
    expect(tasksInWorkspaceRes.ok, `GET /api/tasks?workspace_id=... -> ${tasksInWorkspaceRes.status}`).toBeTruthy();
    const createdB = tasksInWorkspaceRes.body.find((t) => t.title === titleB);
    expect(createdB, 'the workspace-scoped create must be retrievable scoped to its own workspace_id').toBeTruthy();
    expect(
      createdB?.workspace_id,
      'workspace_id must equal the page\'s real workspace id, never NULL/"default"',
    ).toBe(workspace.id);
    expect(
      createdB?.department,
      'department must be backfilled to the canonical slug of the resolved workspace',
    ).toBe(workspace.slug.toLowerCase());
    expect(createdB?.status).toBe('backlog');

    // The card is visible under THIS department's board — the route itself
    // IS the department filter chip (workspace/[slug]/page.tsx locks
    // selectedDepartment to the route), so its presence here already proves
    // department-scoped visibility.

    // ==== PART (c): SSE + instant-routing + persona-pin, via an INDEPENDENT
    //      create the open page did nothing to optimistically render =======
    const beforeCreate = new Date().toISOString();
    const titleC = `E2E sse-broadcast ${Date.now()}`;
    const t0 = Date.now();
    const createRes = await pageFetchJson<{ id: string; workspace_id: string | null }>(page, '/api/tasks', {
      method: 'POST',
      body: { title: titleC, workspace_id: workspace.id },
    });
    const createLatencyMs = Date.now() - t0;
    expect(createRes.ok, `POST /api/tasks -> ${createRes.status}`).toBeTruthy();
    const createdC = createRes.body;
    expect(createdC.id).toBeTruthy();

    // The create response must return fast — proof that persona-pin
    // resolution is kicked off CONCURRENTLY (fire-and-forget) rather than
    // blocking the API response on it (tasks.ts: "Swallow at the source so
    // a background failure never becomes an unhandled rejection").
    expect(
      createLatencyMs,
      `POST /api/tasks took ${createLatencyMs}ms — persona-pin resolution must not block the create response`,
    ).toBeLessThan(5_000);

    // The already-open, already-idle board page must show the new card
    // WITHOUT any navigation or reload — the ONLY delivery mechanism
    // available to it is the task_created SSE broadcast (tasks.ts) received
    // by this page's own useSSE() connection (this create never went through
    // TaskModal's own optimistic addTask()).
    await expect(backlogColumn.getByText(titleC, { exact: true })).toBeVisible({ timeout: 5_000 });

    // Instant routing kicked off and completed: createTaskCore's inline routing
    // (src/lib/tasks.ts, "INSTANT ROUTING") calls the same commitIntakeAssignment
    // that intake-advance uses, and it records a `task_assigned` "Intake-advance
    // routed:" event. It must exist for this exact task within a few seconds of
    // creation (bounded poll, no fixed sleep).
    await expect
      .poll(
        async () => {
          const res = await pageFetchJson<Array<{ type: string; task_id: string | null; message: string }>>(
            page,
            `/api/events?since=${encodeURIComponent(beforeCreate)}&limit=100`,
          );
          if (!res.ok) return false;
          return res.body.some(
            (e) => e.type === 'task_assigned' && e.task_id === createdC.id && e.message.startsWith('Intake-advance routed:'),
          );
        },
        {
          timeout: 10_000,
          intervals: [250, 500, 1_000],
          message:
            'no task_assigned "Intake-advance routed:" event landed for the SSE-broadcast task — instant routing did not kick off',
        },
      )
      .toBe(true);

    // RV-03: remove the rows this test created. Left behind (live), the worker
    // agent and the department workspace become routing candidates for EVERY
    // later test in the same fixture DB (CI retries, --repeat-each), which is
    // what made the title-only create persist an agent/department it asserts
    // must be null, and made the SSE create's routing event land differently.
    // deleteWorkspaceWithTasks archives whatever a hard delete cannot clear,
    // so the leftover can never route again either way.
    await deleteAgent(page, seededAgentId);
    await deleteWorkspaceWithTasks(page, workspace.id);
  });
});
