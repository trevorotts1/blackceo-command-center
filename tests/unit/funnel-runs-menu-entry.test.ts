/**
 * funnel-runs-menu-entry.test.ts: F54FU1, the campaign view's entry on a wide screen.
 *
 * Renders the real Header beside the real MobileNav over the real server read, on
 * an isolated database with made-up records. No browser, no credential, no provider.
 */
import 'next/dist/server/node-environment-baseline'; // before any Next module, so headers() finds a request scope
import './_isolated-db'; // must stay the first import that can reach the database

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { getDb, run } from '../../src/lib/db';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { registerFunnelRun } from '../../src/lib/funnel-runs';
import { FUNNEL_MENU_LABEL, FUNNEL_OPEN_PATH_PREFIX } from '../../src/lib/funnel-surfaces';
import type { Workspace } from '../../src/lib/types';

// ── One client with a funnel run and one without ────────────────────────────

const OWNER = 'owner@client.test';
interface Tenant { host: string; tenantId: string; companyId: string }
const WITH_RUN: Tenant = { host: 'cc.menu-a.test', tenantId: 'tenant-a', companyId: 'company-a' };
const NO_RUN: Tenant = { host: 'cc.menu-b.test', tenantId: 'tenant-b', companyId: 'company-b' };

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify(Object.fromEntries([WITH_RUN, NO_RUN].map((t) => [
  t.host, { tenantId: t.tenantId, companyId: t.companyId, kind: 'self', installationId: `install-${t.companyId}`, subjects: [OWNER] },
])));
process.env.MC_TENANT_SESSION_SECRET = 'menu-test-session-secret';

getDb();
for (const { companyId } of [WITH_RUN, NO_RUN]) {
  const now = new Date().toISOString();
  run('INSERT OR IGNORE INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [companyId, `Name of ${companyId}`, companyId, now, now]);
}
assert.ok(registerFunnelRun({ companyId: WITH_RUN.companyId, locationId: 'location-a' }, { run_id: 'run-1', request_key: 'key-1' }).ok);

const requestOf = async (t: Tenant, signedIn = true): Promise<Headers> => new Headers({
  host: t.host,
  ...(signedIn ? { cookie: `mc_tenant_session=${await signTenantGrant({
    purpose: 'session', tenantId: t.tenantId, companyId: t.companyId, subject: OWNER, host: t.host,
    installationId: `install-${t.companyId}`, exp: Date.now() / 1000 + 3600, nonce: randomUUID(),
  })}` } : {}),
});

// ── A screen: the header a page mounts, and the bar the layout mounts ────────

const dom = new JSDOM('<!doctype html><body></body>', { url: `http://${WITH_RUN.host}/`, pretendToBeVisual: true });
const { document } = dom.window;
Object.assign(globalThis, {
  window: dom.window, self: dom.window, document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  // The header's other reads are not part of this test.
  fetch: async () => Response.json({ error: 'not part of this test' }, { status: 404 }),
});
// react-dom reads it on load. Node has its own from 21 on; GitHub's Node 20 has none.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

interface Screen { header: HTMLElement; menu: HTMLElement; asked: () => number; settle: (work?: () => void) => Promise<void> }

/** Renders both for one caller. `gate` runs before the server read may see who is asking. */
async function onScreen(
  caller: Headers, checks: (screen: Screen) => Promise<void> | void,
  { gate, workspace }: { gate?: () => Promise<void>; workspace?: Workspace } = {},
): Promise<void> {
  const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
  const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external');
  const { RequestCookies } = await import('next/dist/server/web/spec-extension/cookies');
  const { RequestCookiesAdapter } = await import('next/dist/server/web/spec-extension/adapters/request-cookies');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Header } = await import('../../src/components/Header');
  const { default: MobileNav } = await import('../../src/components/MobileNav');

  let asked = 0;
  const unit = {
    type: 'request', phase: 'render',
    get headers() { asked += 1; return gate ? gate().then(() => caller) : caller; },
    get cookies() { return RequestCookiesAdapter.seal(new RequestCookies(caller)); },
  };
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const box = document.body.appendChild(document.createElement('div'));
  await workAsyncStorage.run({ route: '/' } as never, () => workUnitAsyncStorage.run(unit as never, async () => {
    const root = createRoot(box);
    const settle = (work = () => {}) => React.act(async () => { work(); await new Promise((resolve) => setTimeout(resolve, 60)); });
    try {
      await settle(() => root.render(
        React.createElement(AppRouterContext.Provider, { value: router as never },
          React.createElement(PathnameContext.Provider, { value: '/' },
            React.createElement(Header, { workspace }), React.createElement(MobileNav))),
      ));
      await checks({ header: box.querySelector('header')!, menu: box.querySelector('nav')!, asked: () => asked, settle });
    } finally {
      await React.act(async () => root.unmount());
      box.remove();
    }
  }));
}

const entriesIn = (part: HTMLElement) =>
  [...part.querySelectorAll('a')].filter((a) => a.getAttribute('href') === FUNNEL_OPEN_PATH_PREFIX || a.textContent!.includes(FUNNEL_MENU_LABEL));

const BREAKPOINTS = [['', 0], ['sm:', 640], ['md:', 768], ['lg:', 1024], ['xl:', 1280]] as const;
/** Whether Tailwind's classes leave an element on screen at one width: the widest rule that applies wins. */
function shownAt(element: Element, width: number): boolean {
  for (let at: Element | null = element; at; at = at.parentElement) {
    let shown = true;
    for (const [prefix, from] of BREAKPOINTS) {
      if (width < from) continue;
      if (at.classList.contains(`${prefix}hidden`)) shown = false;
      else if (['flex', 'inline-flex', 'inline', 'block', 'grid'].some((display) => at!.classList.contains(prefix + display))) shown = true;
    }
    if (!shown) return false;
  }
  return true;
}

// ── A1: when it shows ───────────────────────────────────────────────────────

test('F54FU1-A1 the header shows the one entry on a wide screen where a funnel run exists, with and without a department', async () => {
  const department = { id: 'ws-1', slug: 'marketing', name: 'Marketing', icon: 'M' } as Workspace;
  for (const workspace of [undefined, department]) {
    await onScreen(await requestOf(WITH_RUN), ({ header }) => {
      const [entry, ...more] = entriesIn(header);
      assert.ok(entry, 'the header has the entry');
      assert.equal(more.length, 0);
      assert.equal(entry.getAttribute('href'), FUNNEL_OPEN_PATH_PREFIX);
      assert.equal(entry.textContent, FUNNEL_MENU_LABEL);
      for (const width of [768, 1024, 1440]) assert.ok(shownAt(entry, width), `on screen at ${width}`);
    }, { workspace });
  }
});

test('F54FU1-A1 the header shows nothing when no run exists, on an error and when signed out', async () => {
  const cases: Array<[string, Headers, (() => Promise<void>)?]> = [
    ['no run', await requestOf(NO_RUN)],
    ['an error', await requestOf(WITH_RUN), () => Promise.reject(new Error('the read failed'))],
    ['signed out', await requestOf(WITH_RUN, false)],
  ];
  for (const [name, caller, gate] of cases) {
    await onScreen(caller, ({ header, asked }) => {
      assert.ok(asked() > 0, `${name}: the server was asked`);
      assert.deepEqual(entriesIn(header).map((a) => a.outerHTML), [], name);
      assert.ok(header.querySelector('a[href="/operator"]'), `${name}: the rest of the header is there`);
    }, { gate });
  }
});

test('F54FU1-A1 the header shows nothing while loading, then the entry once the answer is in', async () => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await onScreen(await requestOf(WITH_RUN), async ({ header, asked, settle }) => {
    assert.ok(asked() > 0, 'the server was asked');
    assert.equal(entriesIn(header).length, 0);
    await settle(answer);
    assert.equal(entriesIn(header).length, 1);
  }, { gate: () => held });
});

// ── A2: its name, its place, and once at every width ────────────────────────

test('F54FU1-A2 the entry has a name, the focus ring of the link beside it, and its place in the keyboard order', async () => {
  await onScreen(await requestOf(WITH_RUN), ({ header }) => {
    const controls = [...header.querySelectorAll<HTMLElement>('a, button')];
    const [entry] = entriesIn(header);
    const beside = header.querySelector('a[href="/operator"]')!;
    assert.equal(controls.indexOf(entry) + 1, controls.indexOf(beside as HTMLElement), 'just before the Operator Console');
    assert.ok(entry.tabIndex === 0 && !entry.hasAttribute('tabindex'), 'the order is the page order');
    // The words leave the screen on a narrower one; the name does not.
    assert.equal(entry.getAttribute('aria-label'), FUNNEL_MENU_LABEL);
    const ring = (link: Element) => [...link.classList].filter((name) => name.startsWith('focus-visible:'));
    assert.ok(ring(entry).some((name) => name.startsWith('focus-visible:ring')));
    assert.deepEqual(ring(entry), ring(beside));
  });
});

test('F54FU1-A2 the entry is on screen once at every width: the mobile menu below md, the header from md up', async () => {
  await onScreen(await requestOf(WITH_RUN), ({ header, menu }) => {
    for (const width of [320, 375, 639, 640, 767, 768, 1023, 1024, 1280, 1920]) {
      const seen = [header, menu].map((part) => entriesIn(part).filter((a) => shownAt(a, width)).length);
      assert.deepEqual(seen, width < 768 ? [0, 1] : [1, 0], `header and mobile menu at ${width}`);
    }
  });
});
