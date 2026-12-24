/**
 * funnel-studio-frame.test.ts: F118, Command Center's Funnel Studio menu entry
 * and frame page. No browser, no credential, no provider: every network call is
 * a stand-in fetch and the menus are drawn over an isolated database.
 */
import 'next/dist/server/node-environment-baseline';
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { getDb, run } from '../../src/lib/db';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { registerFunnelRun } from '../../src/lib/funnel-runs';
import {
  FUNNEL_MENU_LABEL,
  FUNNEL_OPEN_PATH_PREFIX,
  FUNNEL_RUNS_LABEL,
  FUNNEL_RUNS_PATH,
  funnelOpenPath,
} from '../../src/lib/funnel-surfaces';
import {
  appBaseUrl,
  appEmbedUrl,
  appOriginOf,
  appOwnUrl,
  appSessionUrl,
  frameMessageAction,
  funnelStudioEntryShows,
  isPhoneWidth,
  parsePass,
  passMessage,
} from '../../src/components/funnel-studio-frame/protocol';

// ── An isolated database for the menu's real server read ────────────────────

const OWNER = 'owner@f118.test';
interface Tenant { host: string; tenantId: string; companyId: string }
const WITH_RUN: Tenant = { host: 'cc.f118-a.test', tenantId: 'tenant-f118-a', companyId: 'company-f118-a' };
const NO_RUN: Tenant = { host: 'cc.f118-b.test', tenantId: 'tenant-f118-b', companyId: 'company-f118-b' };

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify(Object.fromEntries([WITH_RUN, NO_RUN].map((t) => [
  t.host,
  { tenantId: t.tenantId, companyId: t.companyId, kind: 'self', installationId: `install-${t.companyId}`, subjects: [OWNER] },
])));
process.env.MC_TENANT_SESSION_SECRET = 'f118-frame-test-secret';

getDb();
for (const { companyId } of [WITH_RUN, NO_RUN]) {
  const now = new Date().toISOString();
  run('INSERT OR IGNORE INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [companyId, `Name of ${companyId}`, companyId, now, now]);
}
assert.ok(registerFunnelRun({ companyId: WITH_RUN.companyId, locationId: 'location-f118' }, { run_id: 'run-f118-1', request_key: 'key-f118-1' }).ok);

const requestOf = async (t: Tenant): Promise<Headers> => new Headers({
  host: t.host,
  cookie: `mc_tenant_session=${await signTenantGrant({
    purpose: 'session', tenantId: t.tenantId, companyId: t.companyId, subject: OWNER, host: t.host,
    installationId: `install-${t.companyId}`, exp: Date.now() / 1000 + 3600, nonce: randomUUID(),
  })}`,
});

// ── One browser-like screen for every test ──────────────────────────────────

const APP = 'https://app.f118.test';
const PASS = {
  company_id: 'company-f118-a',
  owner_id: 'owner_f118',
  pass_id: 'pass_f118_test_123',
  issued_at: '2026-12-23T12:00:00Z',
  expires_at: '2026-12-23T12:01:00Z',
  audience: APP,
  box_id: 'box_f118',
  signature: 'sig_f118_test_456',
};

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://cc.f118-a.test/funnel-studio', pretendToBeVisual: true });
const { document } = dom.window;
Object.assign(globalThis, {
  window: dom.window,
  self: dom.window,
  document,
  localStorage: dom.window.localStorage,
  MessageEvent: dom.window.MessageEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

const realFetch = globalThis.fetch;
const realFormSubmit = dom.window.HTMLFormElement.prototype.submit;

interface FetchCall { url: string; method: string; mode?: string; body: string | null }
function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>): {
  calls: FetchCall[];
  restore: () => void;
} {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const call: FetchCall = {
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      mode: init?.mode,
      body: typeof init?.body === 'string' ? init.body : null,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return {
    calls,
    restore: () => { globalThis.fetch = realFetch; },
  };
}

let phoneMatches = false;
const phoneChangeListeners = new Set<() => void>();
function setPhone(phone: boolean, notify = false): void {
  phoneMatches = phone;
  Object.defineProperty(dom.window, 'innerWidth', { value: phone ? 390 : 1280, configurable: true });
  dom.window.matchMedia = ((query: string) => ({
    get matches() { return phoneMatches && query.includes('max-width: 767px'); },
    media: query,
    onchange: null,
    addEventListener: (_event: string, listener: () => void) => { phoneChangeListeners.add(listener); },
    removeEventListener: (_event: string, listener: () => void) => { phoneChangeListeners.delete(listener); },
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof dom.window.matchMedia;
  if (notify) for (const listener of [...phoneChangeListeners]) listener();
}

function resetDom(pathname: string): void {
  dom.window.history.replaceState({}, '', pathname);
  document.body.innerHTML = '';
}

function fakeResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function frameFetch(opts: { connected?: boolean; failApp?: boolean; failPass?: boolean; pairPending?: Promise<void> } = {}) {
  return stubFetch(async (call) => {
    if (call.url.includes('/api/funnel-studio/pair')) {
      if (opts.pairPending) await opts.pairPending;
      return fakeResponse(opts.connected === false ? { connected: false } : { connected: true, app_address: APP, ...(opts.failApp ? {} : { app_ready: true }) });
    }
    if (call.url.startsWith(APP)) {
      if (opts.failApp) throw new TypeError('app unreachable');
      return new Response('', { status: 200 });
    }
    if (call.url.includes('/api/funnel-studio/pass')) {
      if (opts.failPass) return fakeResponse({ error: 'pass_failed' }, 500);
      return fakeResponse(PASS);
    }
    return fakeResponse({ error: 'not part of this test' }, 404);
  });
}

async function waitFor<T>(read: () => T | null | undefined, label: string, tries = 40): Promise<T> {
  for (let i = 0; i < tries; i += 1) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ── Menu screens: the real AppShell and MobileNav over the real server read ──

interface Screen { root: HTMLElement; settle: () => Promise<void>; close: () => Promise<void> }

async function renderMenu(kind: 'appshell' | 'mobilenav', caller: Headers): Promise<Screen> {
  const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
  const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external');
  const { RequestCookies } = await import('next/dist/server/web/spec-extension/cookies');
  const { RequestCookiesAdapter } = await import('next/dist/server/web/spec-extension/adapters/request-cookies');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { default: AppShell } = await import('../../src/components/AppShell');
  const { default: MobileNav } = await import('../../src/components/MobileNav');

  const unit = {
    type: 'request',
    phase: 'render',
    get headers() { return caller; },
    get cookies() { return RequestCookiesAdapter.seal(new RequestCookies(caller)); },
  };
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const box = document.body.appendChild(document.createElement('div'));
  const root = createRoot(box);
  const inRequest = <T,>(fn: () => Promise<T>): Promise<T> =>
    workAsyncStorage.run({ route: '/' } as never, () => workUnitAsyncStorage.run(unit as never, fn));
  const settle = async () => {
    await inRequest(async () => {
      for (let i = 0; i < 2; i += 1) {
        await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      }
    });
  };
  await inRequest(async () => {
    await React.act(async () => {
      root.render(
        React.createElement(AppRouterContext.Provider, { value: router as never },
          React.createElement(PathnameContext.Provider, { value: '/' },
            kind === 'appshell' ? React.createElement(AppShell, null, React.createElement('div')) : React.createElement(MobileNav))),
      );
    });
  });
  return {
    root: box,
    settle,
    close: async () => {
      await inRequest(async () => {
        await React.act(async () => root.unmount());
      });
      box.remove();
    },
  };
}

const menuLinks = (screen: HTMLElement, kind: 'appshell' | 'mobilenav'): HTMLAnchorElement[] =>
  kind === 'appshell'
    ? [...screen.querySelectorAll<HTMLAnchorElement>('aside nav a')]
    : [...screen.querySelectorAll<HTMLAnchorElement>('nav a')];

const funnelLinks = (links: HTMLAnchorElement[]): HTMLAnchorElement[] =>
  links.filter((a) => [FUNNEL_OPEN_PATH_PREFIX, FUNNEL_RUNS_PATH].includes(a.getAttribute('href') ?? '') || (a.textContent ?? '').includes(FUNNEL_MENU_LABEL));

// ── F118-A1: the menu entry ─────────────────────────────────────────────────

test('F118-A1 a paired box shows the entry with no campaign and with one, in F54 place, and no other entry moves', async () => {
  const expected: Record<'appshell' | 'mobilenav', string[]> = {
    appshell: ['Home', 'CEO Board', FUNNEL_MENU_LABEL, 'Department Boards', 'Department Scores', 'Settings'],
    mobilenav: ['Home', 'Headquarters', 'Tasks', 'Board', FUNNEL_MENU_LABEL, 'Operator', 'Settings'],
  };
  for (const kind of ['appshell', 'mobilenav'] as const) {
    for (const tenant of [NO_RUN, WITH_RUN]) {
      resetDom('/');
      const mock = frameFetch({ connected: true });
      try {
        const screen = await renderMenu(kind, await requestOf(tenant));
        try {
          await screen.settle();
          const links = menuLinks(screen.root, kind);
          const entries = funnelLinks(links);
          assert.equal(entries.length, 1, `${kind} ${tenant.companyId}: one entry`);
          assert.equal(entries[0].getAttribute('href'), FUNNEL_OPEN_PATH_PREFIX);
          assert.equal(entries[0].textContent, FUNNEL_MENU_LABEL);
          assert.deepEqual(links.map((a) => a.textContent), expected[kind], `${kind} ${tenant.companyId}: no other entry moves`);
        } finally {
          await screen.close();
        }
      } finally {
        mock.restore();
      }
    }
  }
});

test('F118-A1 an unpaired box, or one whose app does not answer, has only phase one\'s entry, and only with a campaign', async () => {
  for (const closed of [{ connected: false }, { failApp: true }]) for (const kind of ['appshell', 'mobilenav'] as const) {
    resetDom('/');
    let mock = frameFetch(closed);
    try {
      const screen = await renderMenu(kind, await requestOf(NO_RUN));
      try {
        await screen.settle();
        const links = menuLinks(screen.root, kind);
        assert.deepEqual(funnelLinks(links), [], `${kind}: unpaired without a campaign hides it`);
        assert.ok(links.some((a) => a.getAttribute('href') === '/ceo-board'), `${kind}: the rest of the menu is there`);
      } finally {
        await screen.close();
      }
    } finally {
      mock.restore();
    }

    resetDom('/');
    mock = frameFetch(closed);
    try {
      const screen = await renderMenu(kind, await requestOf(WITH_RUN));
      try {
        await screen.settle();
        const links = menuLinks(screen.root, kind);
        const entries = funnelLinks(links);
        assert.equal(entries.length, 1, `${kind}: unpaired with a campaign shows it`);
        assert.equal(entries[0].getAttribute('href'), FUNNEL_RUNS_PATH);
        assert.equal(entries[0].textContent, FUNNEL_RUNS_LABEL);
        const board = links.findIndex((a) => a.getAttribute('href') === '/ceo-board');
        assert.equal(links.indexOf(entries[0]), board + 1, `${kind}: just after Board, as F54 placed it`);
      } finally {
        await screen.close();
      }
    } finally {
      mock.restore();
    }
  }
});

test('F118-A1 the entry stays hidden while the paired read is still loading', async () => {
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  resetDom('/');
  const mock = frameFetch({ pairPending: held });
  try {
    const screen = await renderMenu('mobilenav', await requestOf(NO_RUN));
    try {
      await screen.settle();
      assert.deepEqual(funnelLinks(menuLinks(screen.root, 'mobilenav')), []);
      answer();
      await waitFor(() => funnelLinks(menuLinks(screen.root, 'mobilenav'))[0], 'entry after the paired answer');
    } finally {
      await screen.close();
    }
  } finally {
    mock.restore();
  }
});

test('F118-A1 the surface values and the paired rule', () => {
  assert.equal(FUNNEL_MENU_LABEL, 'Funnel Studio');
  assert.equal(FUNNEL_OPEN_PATH_PREFIX, '/funnel-studio');
  assert.equal(funnelOpenPath('run-1'), '/funnel-studio?campaign=run-1');
  assert.equal(funnelOpenPath('run:1'), '/funnel-studio?campaign=run%3A1');
  assert.equal(funnelStudioEntryShows(true, false), true);
  assert.equal(funnelStudioEntryShows(true, true), true);
  assert.equal(funnelStudioEntryShows(false, true), true);
  assert.equal(funnelStudioEntryShows(false, false), false);
});

// ── F118-A2/A3/A4/A5: the frame page ────────────────────────────────────────

test('F118-A2 the page sets a referrer that names the sender, never no-referrer', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '../../src/app/funnel-studio/page.tsx'), 'utf8');
  const frame = fs.readFileSync(path.resolve(__dirname, '../../src/components/funnel-studio-frame/FunnelStudioFramePage.tsx'), 'utf8');
  assert.match(page, /referrer:\s*'strict-origin-when-cross-origin'/);
  assert.doesNotMatch(page, /no-referrer/);
  assert.doesNotMatch(frame, /no-referrer/);
  assert.match(frame, /referrerPolicy="strict-origin-when-cross-origin"/);
});

test('F118-A2/A3/A4 the framed app gets the pass by message only from its origin and never in a URL', async () => {
  resetDom('/funnel-studio?campaign=run-1');
  setPhone(false);
  const mock = frameFetch();
  const { createRoot } = await import('react-dom/client');
  const React = await import('react');
  const { default: FunnelStudioFramePage } = await import('../../src/components/funnel-studio-frame/FunnelStudioFramePage');
  const box = document.body.appendChild(document.createElement('div'));
  const root = createRoot(box);
  const posted: Array<{ message: unknown; target?: string }> = [];
  let restorePostMessage: (() => void) | null = null;
  try {
    await React.act(async () => { root.render(React.createElement(FunnelStudioFramePage)); });
    const iframe = await waitFor(() => {
      const found = box.querySelector('iframe');
      return found ? found : null;
    }, 'iframe');
    await waitFor(() => {
      const passCalls = mock.calls.filter((c) => c.url.includes('/api/funnel-studio/pass'));
      return passCalls.length === 0 ? true : null;
    }, 'no premature pass');

    assert.equal(iframe.getAttribute('src'), `${APP}/embed?campaign=run-1`);
    assert.equal(dom.window.location.href, 'http://cc.f118-a.test/funnel-studio?campaign=run-1');
    assert.ok(!dom.window.location.href.includes(PASS.pass_id));
    assert.ok([...box.querySelectorAll('a')].every((a) => !(a.getAttribute('href') ?? '').includes(PASS.pass_id)));
    const links = [...box.querySelectorAll('a')];
    assert.equal(links.find((a) => a.textContent === 'Back to Command Center')?.getAttribute('href'), '/');
    assert.equal(links.find((a) => a.textContent === 'Open in its own tab')?.getAttribute('href'), `${APP}/`);

    const frameWindow = iframe.contentWindow!;
    frameWindow.postMessage = ((message: unknown, target?: string) => {
      posted.push({ message, target });
    }) as typeof frameWindow.postMessage;
    restorePostMessage = () => undefined;

    const send = (origin: string, data: unknown) => {
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', { origin, data, source: frameWindow }));
    };

    await React.act(async () => {
      send('https://not-the-app.test', { type: 'ufa:request-pass' });
      send('https://app.f118.test.evil.test', { type: 'ufa:request-pass' });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    assert.equal(mock.calls.filter((c) => c.url.includes('/api/funnel-studio/pass')).length, 0, 'other origins are ignored');
    assert.equal(posted.length, 0);

    await React.act(async () => {
      send(APP, { type: 'ufa:ready' });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    await waitFor(() => (mock.calls.filter((c) => c.url.includes('/api/funnel-studio/pass')).length === 1 ? true : null), 'first pass');
    await waitFor(() => (posted.length === 1 ? true : null), 'first posted pass');
    assert.equal(posted[0].target, APP);
    assert.deepEqual(posted[0].message, passMessage(PASS));
    assert.ok(!JSON.stringify(posted[0].message).includes(undefined));
    assert.equal(mock.calls.find((c) => c.url.includes('/api/funnel-studio/pass'))?.method, 'POST');

    await React.act(async () => {
      send(APP, { type: 'ufa:request-pass' });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    await waitFor(() => (mock.calls.filter((c) => c.url.includes('/api/funnel-studio/pass')).length === 2 ? true : null), 'fresh pass');
    await waitFor(() => (posted.length === 2 ? true : null), 'fresh posted pass');
    assert.equal(posted[1].target, APP);
  } finally {
    restorePostMessage?.();
    await React.act(async () => root.unmount());
    box.remove();
    mock.restore();
  }
});

test('F118-A4 under 768 pixels the app opens as a top page with the pass posted to its address', async () => {
  resetDom('/funnel-studio?campaign=run-7');
  setPhone(true);
  const mock = frameFetch();
  const submitted: Array<{ action: string; method: string; target: string; pass: string }> = [];
  dom.window.HTMLFormElement.prototype.submit = function submit(this: HTMLFormElement) {
    const passInput = this.querySelector<HTMLInputElement>('input[name="pass"]');
    submitted.push({
      action: this.getAttribute('action') ?? '',
      method: (this.getAttribute('method') ?? '').toLowerCase(),
      target: this.getAttribute('target') ?? '',
      pass: passInput?.value ?? '',
    });
  };
  const { createRoot } = await import('react-dom/client');
  const React = await import('react');
  const { default: FunnelStudioFramePage } = await import('../../src/components/funnel-studio-frame/FunnelStudioFramePage');
  const box = document.body.appendChild(document.createElement('div'));
  const root = createRoot(box);
  try {
    await React.act(async () => { root.render(React.createElement(FunnelStudioFramePage)); });
    const form = await waitFor(() => box.querySelector('form') ?? null, 'phone form');
    await waitFor(() => (submitted.length === 1 ? true : null), 'auto-submitted form');

    assert.equal(box.querySelector('iframe'), null, 'no frame on a phone');
    assert.equal(form.getAttribute('method')?.toLowerCase(), 'post');
    assert.equal(form.getAttribute('action'), `${APP}/api/session`);
    assert.notEqual(form.getAttribute('target'), '_blank');
    assert.equal(submitted[0].action, `${APP}/api/session`);
    assert.equal(submitted[0].method, 'post');
    assert.notEqual(submitted[0].target, '_blank');
    assert.deepEqual(JSON.parse(submitted[0].pass), PASS);
    assert.ok(!submitted[0].action.includes(PASS.pass_id));
    assert.equal(dom.window.location.href, 'http://cc.f118-a.test/funnel-studio?campaign=run-7');
    assert.ok(!dom.window.location.href.includes(PASS.pass_id));
    assert.ok([...box.querySelectorAll('a')].every((a) => !(a.getAttribute('href') ?? '').includes(PASS.pass_id)));
    assert.ok(mock.calls.some((c) => c.url.startsWith(APP) && c.mode === 'no-cors'), 'the app was reached before posting');
  } finally {
    dom.window.HTMLFormElement.prototype.submit = realFormSubmit;
    await React.act(async () => root.unmount());
    box.remove();
    mock.restore();
  }
});

test('F118-A4 a ready desktop page that crosses under 768 pixels fetches a fresh pass and opens as a top page', async () => {
  const submitted: Array<{ action: string; method: string; target: string; pass: string }> = [];
  dom.window.HTMLFormElement.prototype.submit = function submit(this: HTMLFormElement) {
    const passInput = this.querySelector<HTMLInputElement>('input[name="pass"]');
    submitted.push({
      action: this.getAttribute('action') ?? '',
      method: (this.getAttribute('method') ?? '').toLowerCase(),
      target: this.getAttribute('target') ?? '',
      pass: passInput?.value ?? '',
    });
  };
  const { createRoot } = await import('react-dom/client');
  const React = await import('react');
  const { default: FunnelStudioFramePage } = await import('../../src/components/funnel-studio-frame/FunnelStudioFramePage');
  try {
    resetDom('/funnel-studio?campaign=run-7');
    setPhone(false);
    const mock = frameFetch();
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    try {
      await React.act(async () => { root.render(React.createElement(FunnelStudioFramePage)); });
      const iframe = await waitFor(() => box.querySelector('iframe') ?? null, 'iframe after desktop ready');
      assert.equal(iframe.getAttribute('src'), `${APP}/embed?campaign=run-7`);
      assert.equal(mock.calls.filter((c) => c.url.includes('/api/funnel-studio/pass')).length, 0, 'no pass fetched on desktop');

      await React.act(async () => {
        setPhone(true, true);
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
      const form = await waitFor(() => box.querySelector('form') ?? null, 'phone form after crossing under 768px');
      await waitFor(() => (submitted.length === 1 ? true : null), 'auto-submitted form after crossing under 768px');

      assert.equal(box.querySelector('iframe'), null, 'no frame after crossing to phone');
      assert.equal(form.getAttribute('method')?.toLowerCase(), 'post');
      assert.equal(form.getAttribute('action'), `${APP}/api/session`);
      assert.equal(submitted[0].action, `${APP}/api/session`);
      assert.equal(submitted[0].method, 'post');
      assert.notEqual(submitted[0].target, '_blank');
      assert.deepEqual(JSON.parse(submitted[0].pass), PASS);
      assert.equal(mock.calls.filter((c) => c.url.includes('/api/funnel-studio/pass')).length, 1, 'one fresh pass fetched after crossing');
    } finally {
      await React.act(async () => root.unmount());
      box.remove();
      mock.restore();
    }

    resetDom('/funnel-studio?campaign=run-7');
    setPhone(false);
    submitted.length = 0;
    const refused = frameFetch({ failPass: true });
    const box2 = document.body.appendChild(document.createElement('div'));
    const root2 = createRoot(box2);
    try {
      await React.act(async () => { root2.render(React.createElement(FunnelStudioFramePage)); });
      await waitFor(() => box2.querySelector('iframe') ?? null, 'iframe after desktop ready');
      await React.act(async () => {
        setPhone(true, true);
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
      const alert = await waitFor(() => box2.querySelector('[role="alert"]') ?? null, 'unreachable message after refused pass');
      assert.equal(alert.textContent, 'Funnel Studio cannot be reached right now');
      assert.equal(box2.querySelector('form'), null);
      assert.equal(submitted.length, 0, 'no form submitted without a pass');
    } finally {
      await React.act(async () => root2.unmount());
      box2.remove();
      refused.restore();
    }
  } finally {
    dom.window.HTMLFormElement.prototype.submit = realFormSubmit;
  }
});

test('F118-A5 with the app unreachable the page says so and offers the campaign view', async () => {
  for (const options of [
    { failApp: true },
    { connected: false },
    { failPass: true },
  ]) {
    resetDom('/funnel-studio');
    setPhone(Boolean(options.failPass));
    const mock = frameFetch(options);
    const { createRoot } = await import('react-dom/client');
    const React = await import('react');
    const { default: FunnelStudioFramePage } = await import('../../src/components/funnel-studio-frame/FunnelStudioFramePage');
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    try {
      await React.act(async () => { root.render(React.createElement(FunnelStudioFramePage)); });
      const alert = await waitFor(() => box.querySelector('[role="alert"]') ?? null, 'unreachable message');
      assert.equal(alert.textContent, 'Funnel Studio cannot be reached right now');
      const campaign = [...box.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/funnel-runs');
      assert.ok(campaign, 'offers the phase one campaign view');
      assert.equal(box.querySelector('iframe'), null);
      assert.equal(box.querySelector('form'), null);
    } finally {
      await React.act(async () => root.unmount());
      box.remove();
      mock.restore();
    }
  }

  resetDom('/funnel-studio?campaign=run-7');
  setPhone(false);
  const mock = frameFetch({ failApp: true });
  const { createRoot } = await import('react-dom/client');
  const React = await import('react');
  const { default: FunnelStudioFramePage } = await import('../../src/components/funnel-studio-frame/FunnelStudioFramePage');
  const box = document.body.appendChild(document.createElement('div'));
  const root = createRoot(box);
  try {
    await React.act(async () => { root.render(React.createElement(FunnelStudioFramePage)); });
    const alert = await waitFor(() => box.querySelector('[role="alert"]') ?? null, 'unreachable message with a campaign');
    assert.equal(alert.textContent, 'Funnel Studio cannot be reached right now');
    const offers = [...box.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    assert.ok(offers.includes('/funnel-runs/run-7'), 'offers that campaign\'s phase one view');
    assert.ok(!offers.includes('/funnel-runs'), 'does not offer the list page when a campaign is named');
    assert.equal(box.querySelector('iframe'), null);
    assert.equal(box.querySelector('form'), null);
  } finally {
    await React.act(async () => root.unmount());
    box.remove();
    mock.restore();
  }
});

test('F118-A2 the pure rules: https app address, origin check, pass shape', () => {
  assert.equal(appBaseUrl('https://app.example.test/'), 'https://app.example.test');
  assert.equal(appBaseUrl('http://app.example.test'), null);
  assert.equal(appBaseUrl('https://user:pw@app.example.test'), null);
  assert.equal(appBaseUrl('https://app.example.test/?x=1'), null);
  assert.equal(appOriginOf('https://app.example.test/base'), 'https://app.example.test');
  assert.equal(appEmbedUrl('https://app.example.test', 'run-1'), 'https://app.example.test/embed?campaign=run-1');
  assert.equal(appEmbedUrl('https://app.example.test', 'bad value'), 'https://app.example.test/embed');
  assert.equal(appEmbedUrl('https://app.example.test/base', 'run-1'), 'https://app.example.test/base/embed?campaign=run-1');
  assert.equal(appSessionUrl('https://app.example.test'), 'https://app.example.test/api/session');
  assert.equal(appSessionUrl('https://app.example.test/base'), 'https://app.example.test/base/api/session');
  assert.equal(appOwnUrl('https://app.example.test'), 'https://app.example.test/');
  assert.equal(appOwnUrl('https://app.example.test/base'), 'https://app.example.test/base/');
  assert.equal(isPhoneWidth(767), true);
  assert.equal(isPhoneWidth(768), false);

  assert.equal(frameMessageAction(APP, { type: 'ufa:ready' }, APP), 'send-pass');
  assert.equal(frameMessageAction(APP, { type: 'ufa:request-pass' }, APP), 'send-pass');
  assert.equal(frameMessageAction('https://other.test', { type: 'ufa:request-pass' }, APP), 'ignore');
  assert.equal(frameMessageAction('http://app.f118.test', { type: 'ufa:request-pass' }, APP), 'ignore');
  assert.equal(frameMessageAction(APP, { type: 'other' }, APP), 'ignore');
  assert.equal(frameMessageAction(APP, null, APP), 'ignore');
  assert.equal(frameMessageAction(APP, { type: 'ufa:ready' }, null), 'ignore');

  assert.deepEqual(parsePass(PASS), PASS);
  assert.equal(parsePass({ ...PASS, signature: '' }), null);
  assert.equal(parsePass({ ...PASS, box_id: 7 }), null);
  assert.equal(parsePass(null), null);
});
