/**
 * header-funnel-entry.test.ts: JOINCC2 HEADER-ENTRY, the desktop Header's Funnel
 * Studio entry on a paired box with no campaign. Renders the real Header over
 * the real pairing status read and an isolated database.
 */
import 'next/dist/server/node-environment-baseline';
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { getDb, run } from '../../src/lib/db';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { FUNNEL_MENU_LABEL, FUNNEL_OPEN_PATH_PREFIX } from '../../src/lib/funnel-surfaces';
import { GET as pairGet } from '../../src/app/api/funnel-studio/pair/route';

const OWNER = 'owner@header-funnel.test';
const TENANT_ID = 'tenant-header-funnel';
const COMPANY_ID = 'company-header-funnel';
const HOST = 'cc.header-funnel.test';

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  [HOST]: {
    tenantId: TENANT_ID,
    companyId: COMPANY_ID,
    kind: 'self',
    installationId: 'install-header-funnel',
    subjects: [OWNER],
  },
});
process.env.MC_TENANT_SESSION_SECRET = 'header-funnel-test-secret';

getDb();
const now = new Date().toISOString();
run('INSERT OR IGNORE INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [
  COMPANY_ID, 'Header Funnel Test', COMPANY_ID, now, now,
]);
run(`INSERT OR REPLACE INTO funnel_studio_pairing
  (id, box_id, company_id, app_address, box_address, public_key, paired_at)
  VALUES (1, ?, ?, ?, ?, ?, ?)`, [
  'box-header-funnel', COMPANY_ID, 'https://app.header-funnel.test', `https://${HOST}`, 'public-key', now,
]);

const dom = new JSDOM('<!doctype html><body></body>', { url: `http://${HOST}/`, pretendToBeVisual: true });
const { document } = dom.window;
Object.assign(globalThis, {
  window: dom.window,
  self: dom.window,
  document,
  localStorage: dom.window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

test('JOINCC2 HEADER-ENTRY the real Header on a paired box with no campaign shows the Funnel Studio entry', async () => {
  const caller = new Headers({
    host: HOST,
    cookie: `mc_tenant_session=${await signTenantGrant({
      purpose: 'session', tenantId: TENANT_ID, companyId: COMPANY_ID, subject: OWNER, host: HOST,
      installationId: 'install-header-funnel', exp: Date.now() / 1000 + 3600, nonce: randomUUID(),
    })}`,
  });

  // The Header's other reads are not part of this test.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/funnel-studio/pair') && (init?.method ?? 'GET').toUpperCase() === 'GET') {
      return pairGet(new Request(`http://${HOST}${url}`, { headers: caller }) as never);
    }
    if (url === 'https://app.header-funnel.test/embed') return new Response('', { status: 200 });
    return Response.json({ error: 'not part of this test' }, { status: 404 });
  }) as typeof fetch;

  const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
  const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external');
  const { RequestCookies } = await import('next/dist/server/web/spec-extension/cookies');
  const { RequestCookiesAdapter } = await import('next/dist/server/web/spec-extension/adapters/request-cookies');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Header } = await import('../../src/components/Header');

  const unit = {
    type: 'request',
    phase: 'render',
    get headers() { return caller; },
    get cookies() { return RequestCookiesAdapter.seal(new RequestCookies(caller)); },
  };
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const box = document.body.appendChild(document.createElement('div'));
  const root = createRoot(box);
  try {
    await workAsyncStorage.run({ route: '/' } as never, () => workUnitAsyncStorage.run(unit as never, async () => {
      await React.act(async () => {
        root.render(
          React.createElement(AppRouterContext.Provider, { value: router as never },
            React.createElement(PathnameContext.Provider, { value: '/' },
              React.createElement(Header))),
        );
      });
      await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

      const entries = [...box.querySelectorAll('a')].filter(
        (a) => a.getAttribute('href') === FUNNEL_OPEN_PATH_PREFIX || (a.textContent ?? '').includes(FUNNEL_MENU_LABEL),
      );
      assert.equal(entries.length, 1, 'the Header shows the Funnel Studio entry on a paired box with no campaign');
      assert.equal(entries[0].getAttribute('href'), FUNNEL_OPEN_PATH_PREFIX);
      assert.equal(entries[0].getAttribute('aria-label'), FUNNEL_MENU_LABEL);
      assert.equal(entries[0].textContent, FUNNEL_MENU_LABEL);
      assert.ok(box.querySelector('a[href="/operator"]'), 'the rest of the Header is there');
    }));
  } finally {
    await React.act(async () => root.unmount());
    box.remove();
  }
});
