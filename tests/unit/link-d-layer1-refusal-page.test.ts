/**
 * LINK-D — the Layer-1 misconfiguration refusal (the bare-JSON branch of
 * `unauthorized`, reached for every request when REQUIRE_CF_ACCESS=true and no
 * edge assertion arrived) is the same friendly page on a browser navigation —
 * and stays machine-readable JSON for an /api/ caller. Same status in both
 * envelopes.
 *
 * REQUIRE_CF_ACCESS is snapshotted when src/middleware.ts is first imported, so
 * this case lives in its OWN file (its own test process) and sets the env
 * BEFORE the single import, instead of re-importing a cache-busted copy of the
 * module inside a file that already imported it with the flag off.
 *
 * Run: node --import tsx --test tests/unit/link-d-layer1-refusal-page.test.ts
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const HOST = 'linkd.example';

let middleware: (request: unknown) => Promise<{
  status: number;
  headers: { get: (name: string) => string | null };
  text: () => Promise<string>;
  json: () => Promise<{ error: string }>;
}>;
let NextRequest: new (input: URL, init?: { headers?: Record<string, string> }) => unknown;

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.REQUIRE_CF_ACCESS = 'true';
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
  process.env.CC_PORT = '9'; // dead port: never touches a live box's :4000
  ({ NextRequest } = (await import('next/server')) as unknown as { NextRequest: typeof NextRequest });
  ({ middleware } = (await import('../../src/middleware')) as unknown as { middleware: typeof middleware });
});

test('layer-1 refusal — page navigation gets the friendly page, API keeps JSON', async () => {
  const page = await middleware(
    new NextRequest(new URL(`https://${HOST}/`), {
      headers: { host: HOST, accept: 'text/html,application/xhtml+xml' },
    }),
  );
  assert.equal(page.status, 403);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
  const html = await page.text();
  assert.match(html, /Re-open your private interview link/);
  for (const m of html.matchAll(/href="([^"]*)"/g)) {
    assert.equal(m[1], '/cdn-cgi/access/logout', `the page links to ${m[1]}, which refuses this same client`);
  }

  const api = await middleware(
    new NextRequest(new URL(`https://${HOST}/api/tasks`), {
      headers: { host: HOST, accept: 'application/json' },
    }),
  );
  assert.equal(api.status, 403);
  assert.match(api.headers.get('content-type') || '', /application\/json/);
  assert.match((await api.json()).error, /verified tenant identity/);
});
