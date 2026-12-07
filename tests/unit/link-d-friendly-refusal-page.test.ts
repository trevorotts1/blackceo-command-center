/**
 * LINK-D — friendly refusal pages, no dead ends (LINK-10, and the plain
 * refusal page in LINK-2).
 *
 * The REAL src/middleware.ts runs against real NextRequests on a registered
 * fixture host. One test per case the client can be in:
 *
 *   1. not finished, no session      -> "Re-open your private interview link"
 *   2. finished, no session          -> "your interview is finished … send my
 *                                       dashboard link" — and NEVER the
 *                                       re-open-the-interview-link advice,
 *                                       because that link now refuses them
 *   3. signed in with a refused email -> the email is shown, with a sign-out
 *                                       button (the only action that fixes it)
 *
 * Each test also asserts NO DEAD ENDS: every href the page emits must be one
 * that works for the client reading it. `/` and `/interview` refuse these
 * clients, so a page linking to them just loops the client back to itself.
 *
 * Case 2 uses a real loopback gate-status stub (node:http) so the middleware's
 * own completion fallback is what decides "finished" — the same code path a
 * finished box takes. Case 1 points CC_PORT at a dead port so the fallback
 * answers "not complete" and never touches a live box's :4000.
 *
 * Run: node --import tsx --test tests/unit/link-d-friendly-refusal-page.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const HOST = 'linkd.example';
const CF_JWT_HEADER = 'cf-access-jwt-assertion';
const CF_EMAIL_HEADER = 'cf-access-authenticated-user-email';
const SIGN_OUT_PATH = '/cdn-cgi/access/logout';

let middleware: (request: unknown) => Promise<{
  status: number;
  headers: { get: (name: string) => string | null };
  text: () => Promise<string>;
}>;
let NextRequest: new (input: URL, init?: { headers?: Record<string, string> }) => unknown;
let stub: http.Server;
let stubPort = 0;

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.MC_API_TOKEN = 'linkd-fixture-token';
  process.env.WEBHOOK_SECRET = 'linkd-fixture-webhook';
  process.env.MC_TENANT_SESSION_SECRET = 'linkd-fixture-session-secret';
  process.env.MC_INTERVIEW_COOKIE_SECRET = 'linkd-fixture-cookie-secret';
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: {
      tenantId: 'linkd-self',
      companyId: 'default',
      kind: 'self',
      installationId: 'linkd-install',
      allowedEmails: ['invited@linkd.example'],
    },
  });
  process.env.CC_PORT = '9'; // dead port: fallback answers "not complete" fast
  ({ NextRequest } = (await import('next/server')) as unknown as { NextRequest: typeof NextRequest });
  ({ middleware } = (await import('../../src/middleware')) as unknown as {
    middleware: typeof middleware;
  });

  // Loopback gate-status stub for case 2 — the middleware's own fallback fetch.
  stub = http.createServer((req, res) => {
    if (req.url === '/api/interview/gate-status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ interviewComplete: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  stubPort = (stub.address() as AddressInfo).port;
});

after(async () => {
  process.env.CC_PORT = '9';
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

function pageLoad(pathname: string, extra: Record<string, string> = {}) {
  return middleware(
    new NextRequest(new URL(`https://${HOST}${pathname}`), {
      headers: { host: HOST, accept: 'text/html,application/xhtml+xml', ...extra },
    }),
  );
}

function hrefs(html: string): string[] {
  return Array.from(html.matchAll(/href="([^"]*)"/g)).map((m) => m[1]);
}

function assertNoDeadEnds(html: string, label: string) {
  for (const href of hrefs(html)) {
    assert.equal(
      href,
      SIGN_OUT_PATH,
      `${label}: the page links to ${href}, which refuses this same client — every href must be a page that works for them`,
    );
  }
}

test('case 1 — not finished, no session: sends the client to the link in their message', async () => {
  const response = await pageLoad('/');
  assert.equal(response.status, 403);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  const html = await response.text();
  assert.match(html, /Re-open your private interview link/);
  assert.match(html, /If that link no longer opens, reply to the message that sent it/);
  assert.doesNotMatch(html, /send my dashboard link/, 'an unfinished client must not be told the interview is finished');
  assertNoDeadEnds(html, 'case 1');
});

test('case 2 — finished, no session: dashboard-link instruction, never re-open the interview link', async () => {
  process.env.CC_PORT = String(stubPort);
  try {
    const response = await pageLoad('/');
    assert.equal(response.status, 403);
    const html = await response.text();
    assert.match(html, /Your interview is finished/);
    assert.match(html, /message your assistant: send my dashboard link/);
    assert.doesNotMatch(
      html,
      /Re-open your private interview link/,
      'LINK-10: a finished client must never be told to re-open an interview link the system refuses',
    );
    assertNoDeadEnds(html, 'case 2');
  } finally {
    process.env.CC_PORT = '9';
  }
});

test('case 3 — signed in with a refused email: shows the email and a sign-out button', async () => {
  const response = await pageLoad('/', {
    [CF_JWT_HEADER]: 'fixture.jwt.that.does.not.verify',
    [CF_EMAIL_HEADER]: 'wrong@linkd.example',
  });
  assert.equal(response.status, 403);
  const html = await response.text();
  assert.match(html, /wrong@linkd\.example/, 'the refused client must see which email was refused');
  assert.match(html, /does not recognise that email/);
  assert.match(html, /<a href="\/cdn-cgi\/access\/logout"[^>]*>Sign out<\/a>/, 'a sign-out button is the one action that fixes it');
  assert.doesNotMatch(html, /Re-open your private interview link/, 'a signed-in client is never sent back to the interview link');
  assert.doesNotMatch(html, /send my dashboard link/, 'their sign-in is the problem, not the missing dashboard link');
  assertNoDeadEnds(html, 'case 3');
});

/**
 * The Layer-1 misconfiguration refusal (the bare-JSON branch of `unauthorized`,
 * called for every page when REQUIRE_CF_ACCESS=true and no edge assertion
 * arrived) is the same friendly page on a browser navigation — and stays
 * machine-readable JSON for an /api/ caller. Same status in both envelopes.
 *
 * REQUIRE_CF_ACCESS is snapshotted at module import, so this case loads its OWN
 * fresh copy of the middleware (`?layer1` cache-buster) after setting the env.
 */
test('layer-1 refusal — page navigation gets the friendly page, API keeps JSON', async () => {
  process.env.REQUIRE_CF_ACCESS = 'true';
  try {
    const fresh = (await import('../../src/middleware?layer1')) as unknown as { middleware: typeof middleware };
    const page = await fresh.middleware(
      new NextRequest(new URL(`https://${HOST}/`), {
        headers: { host: HOST, accept: 'text/html,application/xhtml+xml' },
      }),
    );
    assert.equal(page.status, 403);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    const html = await page.text();
    assert.match(html, /Re-open your private interview link/);
    assertNoDeadEnds(html, 'layer-1 page');

    const api = await fresh.middleware(
      new NextRequest(new URL(`https://${HOST}/api/tasks`), {
        headers: { host: HOST, accept: 'application/json' },
      }),
    );
    assert.equal(api.status, 403);
    assert.match(api.headers.get('content-type') || '', /application\/json/);
    assert.match((await api.json()).error, /verified tenant identity/);
  } finally {
    delete process.env.REQUIRE_CF_ACCESS;
  }
});
