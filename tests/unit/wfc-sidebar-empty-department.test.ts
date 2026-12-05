/**
 * F-21 (I-35) — an empty department in the minimized sidebar is a label, not a
 * link. A department with no workspace row has nothing at /workspace/<id>, so
 * the minimized rail must render a non-clickable entry with a tooltip and never
 * produce `/workspace/<department-id>` navigation.
 *
 * Renders the REAL AgentsSidebar (jsdom + react-dom) with the REAL
 * /api/workspaces and /api/agents responses stubbed; `next/navigation`'s
 * `router.push` is captured so a navigation attempt cannot be missed. Nothing
 * here restates the component.
 *
 * Command:
 *   node --import tsx --import ./tests/setup/no-owner-telegram.ts \
 *     --import ./tests/setup/tmp-sandbox.ts \
 *     --test tests/unit/wfc-sidebar-empty-department.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks, Module } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';

// tsx loads .tsx through Node's CJS loader, so the stub must be a real .cjs
// file on disk (a `data:` URL cannot be required). It hands the component the
// shared router under test.
const STUB_DIR = mkdtempSync(join(tmpdir(), 'wfc-f21-navstub-'));
const NAV_STUB = join(STUB_DIR, 'next-navigation.cjs');
writeFileSync(NAV_STUB, `exports.useRouter = () => globalThis.__wfcRouter;\nexports.usePathname = () => '/';\n`);
// `module.registerHooks` is synchronous, same-thread and sees BOTH require() and
// import — but it only exists on Node >= 22.15. CI's Node 20 line (package.json
// engines: ^20.19) lacks it, so the CJS resolver is patched directly there: tsx
// loads .tsx components through the CJS loader, and Module._resolveFilename is
// what require('next/navigation') hits. Same-thread in both cases, so the stub
// is in place before the dynamic import of AgentsSidebar below either way.
if (typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'next/navigation') return { url: pathToFileURL(NAV_STUB).href, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
} else {
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function patchedResolve(this: unknown, request: string, parent: unknown, isMain?: boolean, options?: unknown): string {
    if (request === 'next/navigation') return NAV_STUB;
    return origResolve.call(this, request, parent, isMain, options);
  };
}
process.on('exit', () => {
  try {
    rmSync(STUB_DIR, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup: must never mask the suite's own result.
  }
});

// ── jsdom harness (set before react-dom is imported) ───────────────────────
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.navigator = dom.window.navigator;
g.self = dom.window;
g.IS_REACT_ACT_ENVIRONMENT = true;

/** A workspaces response holding exactly ONE real department row. */
const WORKSPACES = [
  {
    id: 'ws-1',
    slug: 'master-orchestrator',
    name: 'Master Orchestrator',
    icon: '🧠',
    head_agent_name: 'Orchestrator',
    taskCounts: { total: 2, done: 1 },
  },
];

function stubFetch(): void {
  g.fetch = async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url.startsWith('/api/workspaces')) return json(WORKSPACES);
    if (url.startsWith('/api/agents')) return json({ agents: [] });
    if (url.startsWith('/api/openclaw/sessions')) return json([]);
    throw new Error(`unexpected fetch: ${url}`);
  };
}

const act = async (fn: () => void | Promise<void>): Promise<void> => {
  const { act: reactAct } = await import('react');
  await reactAct(async () => {
    await fn();
  });
};

interface Harness {
  root: HTMLElement;
  pushes: string[];
  unmount: () => Promise<void>;
}

/**
 * Render the sidebar in /tasks/all mode (navigateOnSelect) and minimize it —
 * the exact mode where an empty department could reach a missing workspace.
 */
async function renderMinimizedSidebar(): Promise<Harness> {
  const pushes: string[] = [];
  g.__wfcRouter = {
    push: (href: string) => pushes.push(href),
    replace: () => {},
    refresh: () => {},
    back: () => {},
    forward: () => {},
    prefetch: () => {},
  };

  const { AgentsSidebar } = await import('../../src/components/AgentsSidebar');
  const { createRoot } = await import('react-dom/client');

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(() => root.render(createElement(AgentsSidebar, { navigateOnSelect: true })));
  // Let the load effects settle (the fetch stubs resolve immediately).
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

  const minimize = Array.from(container.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === 'Minimize departments',
  );
  assert.ok(minimize, 'the sidebar exposes its minimize control');
  await act(() => minimize!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));

  return {
    root: container,
    pushes,
    unmount: async () => {
      await act(() => root.unmount());
      container.remove();
    },
  };
}

const click = (el: Element) =>
  act(() => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));

test('[F-21] a department with no workspace renders as a non-clickable label', async () => {
  stubFetch();
  const { root, pushes, unmount } = await renderMinimizedSidebar();

  try {
    // A department WITHOUT a workspace row keeps its minimized entry...
    const empty = root.querySelector('[data-testid="dept-empty-marketing-growth"]');
    assert.ok(empty, 'an empty department keeps its minimized entry');

    // ...as a LABEL, never a button or a link.
    assert.equal(empty!.tagName, 'DIV', 'the empty entry is not a button');
    assert.equal(empty!.closest('button'), null, 'the empty entry is not inside a button');
    assert.equal(empty!.querySelector('button'), null, 'the empty entry holds no button');
    assert.equal(root.querySelector('a[href*="/workspace/"]'), null, 'no workspace link is rendered');

    // ...with a tooltip.
    assert.ok((empty!.getAttribute('title') ?? '').length > 0, 'the empty entry carries a tooltip');

    // The one REAL department still renders a working entry.
    assert.ok(
      root.querySelector('[data-testid="dept-group-leadership-planning"] button'),
      'the populated department stays clickable',
    );

    // Clicking the empty label navigates nowhere.
    await click(empty!);
    assert.deepEqual(pushes, [], 'no /workspace/<department-id> navigation was produced at all');
  } finally {
    await unmount();
  }
});

test('[F-21] negative control: a populated department still navigates', async () => {
  stubFetch();
  const { root, pushes, unmount } = await renderMinimizedSidebar();

  try {
    const realEntry = root.querySelector('[data-testid="dept-group-leadership-planning"] button');
    assert.ok(realEntry, 'the populated department renders a button');
    await click(realEntry!);
    assert.deepEqual(pushes, ['/workspace/master-orchestrator'], 'a real department navigates');
  } finally {
    await unmount();
  }
});
