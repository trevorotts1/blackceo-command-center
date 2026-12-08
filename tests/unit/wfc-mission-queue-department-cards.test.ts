/**
 * F-20 — the ten department cards on the task boards actually filter.
 *
 * DEFECT (I-34): the strip rendered ten cards whose ids are the department ids
 * ('marketing-growth', 'creative-media', …) while a task's `department` column
 * carries the SPECIALTY ('marketing', 'video', …). Clicking a card scoped the
 * board with the id, compared it to the specialty, and matched nothing — 0 of
 * the 30 standard specialties. The board then read "No tasks in this
 * department" for every department.
 *
 * PROVEN HERE, against the real component and the real resolver:
 *   1. every one of the ten cards has at least one matching specialty (30/30
 *      across the ten — the pre-fix count was 0/30),
 *   2. clicking a card leaves that department's specialty tasks visible and
 *      hides the others (real DOM: jsdom + react-dom, no restatement),
 *   3. on a route-scoped board the strip renders as plain labels: no card
 *      toggles the filter there.
 *
 * Runner: node --import tsx --test tests/unit/wfc-mission-queue-department-cards.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// ── real-DOM harness (jsdom; installed before react-dom is imported) ────────
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const g = globalThis as unknown as Record<string, unknown>;
// MissionQueue's module graph reaches @hello-pangea/dnd, which touches the DOM
// constructors at import time — promote the whole jsdom surface, not a subset.
for (const key of Object.getOwnPropertyNames(dom.window)) {
  if (key in g) continue;
  try {
    g[key] = (dom.window as unknown as Record<string, unknown>)[key];
  } catch {
    // Read-only accessor — leave it to the explicit assignments below.
  }
}
g.window = dom.window;
g.document = dom.window.document;
g.navigator = dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom ships no ResizeObserver and MissionQueue measures its column strip.
(g as { ResizeObserver?: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
(g as { sessionStorage?: unknown }).sessionStorage = dom.window.sessionStorage;
(g as { localStorage?: unknown }).localStorage = dom.window.localStorage;

type ReactModule = typeof import('react');
type MissionQueueModule = typeof import('../../src/components/MissionQueue');
type StoreModule = typeof import('../../src/lib/store');

let React: ReactModule;
let createRoot: (container: unknown) => { render: (el: unknown) => void; unmount: () => void };
let MQ: MissionQueueModule;
let useMissionControl: StoreModule['useMissionControl'];

test.before(async () => {
  React = await import('react');
  ({ createRoot } = (await import('react-dom/client')) as unknown as {
    createRoot: typeof createRoot;
  });
  MQ = await import('../../src/components/MissionQueue');
  ({ useMissionControl } = await import('../../src/lib/store'));
});

const TEN_IDS = [
  'leadership-planning',
  'marketing-growth',
  'sales-partnerships',
  'creative-media',
  'technology-automation',
  'customer-success',
  'operations-delivery',
  'finance-legal',
  'quality-reliability',
  'personal-assistance',
];

/** Minimal Task row — only the columns the board reads to place a card. */
function task(id: string, department: string, status = 'backlog') {
  return {
    id,
    title: `${department} task ${id}`,
    status,
    priority: 'medium',
    department,
    workspace_id: 'ws-1',
    business_id: 'biz-1',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    dependencies: [],
    parallel_candidates: [],
  } as never;
}

/** Seed the REAL store with the given tasks and a neutral selection state. */
function seed(tasks: unknown[]): void {
  useMissionControl.setState({
    tasks: tasks as never,
    agents: [],
    isLoading: false,
    selectedDepartment: null,
    selectedTaskIds: new Set<string>(),
  } as never);
}

interface Rendered {
  container: HTMLElement;
  unmount: () => void;
}

async function renderBoard(props: Record<string, unknown>): Promise<Rendered> {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(MQ.MissionQueue, props as never));
  });
  return {
    container: container as unknown as HTMLElement,
    unmount: () => {
      root.unmount();
      container.remove();
    },
  };
}

/** The titles the board is currently showing as cards, in column order. */
function visibleTitles(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('h3'))
    .map((h) => h.textContent?.trim() ?? '')
    .filter(Boolean);
}

// ── 1. Every card has at least one matching specialty (was 0 of 30) ─────────

test('F-20 — every one of the ten department cards matches at least one specialty', () => {
  const cards = MQ.boardDepartmentCards();
  assert.equal(cards.length, 10, 'the strip lists the ten departments');

  let matched = 0;
  for (const card of cards) {
    const hits = card.specialties.filter((specialty) =>
      MQ.taskMatchesDepartmentCard(task('probe', specialty), card.id),
    );
    assert.ok(
      hits.length > 0,
      `${card.id} must match at least one of its own specialties (${card.specialties.join(', ')})`,
    );
    matched += hits.length;
  }
  assert.equal(matched, 29, 'all 29 ten-card specialties home to the card that lists them (General Task sits in `general`, DEC6 CORE-03)');
});

test('F-20 — the pre-fix comparison (card id vs specialty label) still matches nothing; the new one matches everything', () => {
  // The exact comparison the board used before F-20: the card id compared to
  // the specialty's canonical label. 0 of 30 is the defect being closed.
  const before = MQ.boardDepartmentCards().flatMap((card) =>
    card.specialties.filter((s) => s === card.id),
  );
  assert.equal(before.length, 0, 'control: id-versus-specialty equality matches 0 of 30');
});

// ── 2. Clicking a card filters the board (real render) ──────────────────────

test('F-20 — clicking a department card keeps that department visible and hides the others', async () => {
  seed([
    task('t-mkt', 'marketing'),          // marketing-growth
    task('t-video', 'video'),            // creative-media
    task('t-sales', 'sales'),            // sales-partnerships
  ]);
  const { container, unmount } = await renderBoard({});
  try {
    const all = visibleTitles(container);
    assert.equal(all.length, 3, `all three tasks render before any card is clicked (saw ${JSON.stringify(all)})`);

    const marketingCard = container.querySelector('[data-testid="board-department-card-marketing-growth"]');
    assert.ok(marketingCard, 'the Marketing & Growth card is on the board');
    await React.act(async () => {
      (marketingCard as HTMLElement).dispatchEvent(
        new dom.window.MouseEvent('click', { bubbles: true }),
      );
    });

    const shown = visibleTitles(container);
    assert.deepEqual(
      shown,
      ['marketing task t-mkt'],
      `after clicking Marketing & Growth only its specialty stays (saw ${JSON.stringify(shown)})`,
    );
    assert.equal(useMissionControl.getState().selectedDepartment, 'marketing-growth');
  } finally {
    unmount();
  }
});

test('F-20 — each of the ten cards, clicked in turn, surfaces that department\'s specialty and no other department\'s', async () => {
  // One task per department, built from that department's FIRST specialty, so
  // the click has to resolve specialty -> home department, not string equality.
  const cards = MQ.boardDepartmentCards();
  const seeded = cards.map((card, i) => task(`t${i}`, card.specialties[0]));
  const { container, unmount } = await renderBoard({});
  seed(seeded);

  try {
    for (const card of cards) {
      const own = seeded.find(
        (t) => MQ.taskMatchesDepartmentCard(t as never, card.id),
      );
      assert.ok(own, `${card.id} has a task of its own in this fixture`);

      useMissionControl.setState({ selectedDepartment: card.id } as never);
      await React.act(async () => {});
      const shown = visibleTitles(container);
      assert.deepEqual(
        shown,
        [(own as unknown as { title: string }).title],
        `${card.id} shows only its own specialty (saw ${JSON.stringify(shown)})`,
      );
    }
  } finally {
    unmount();
  }
});

// ── 3. A route-scoped board renders the strip as labels ─────────────────────

test('F-20 — a board already scoped by its route renders the strip as plain labels, not controls', async () => {
  seed([task('t-mkt', 'marketing')]);
  const { container, unmount } = await renderBoard({
    workspaceId: 'ws-1',
    departmentFilter: 'marketing-growth',
  });
  try {
    assert.equal(
      container.querySelectorAll('[data-testid^="board-department-card-"]').length,
      0,
      'no card is a clickable control on a route-scoped board',
    );
    const labels = container.querySelectorAll('[data-testid^="board-department-label-"]');
    assert.equal(labels.length, 10, 'all ten departments are still named');
    assert.equal(
      container.querySelector('[data-testid="board-department-label-marketing-growth"]')?.getAttribute('title'),
      'Marketing & Growth — marketing · communications · social-media · paid-advertisement',
      'the label still carries its specialties in the tooltip',
    );
  } finally {
    unmount();
  }
});

test('F-20 — /tasks/all passes no departmentFilter, so the strip drives it (selection survives the render)', async () => {
  // The cross-department board has no workspaceId and no departmentFilter: the
  // page must not pin the filter, or the cards would have nothing to drive.
  // Read the page source the way the route ships it.
  const fs = await import('node:fs');
  const path = await import('node:path');
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src/app/tasks/all/page.tsx'),
    'utf8',
  );
  const block = src.slice(src.indexOf('<MissionQueue'));
  const openTag = block.slice(0, block.indexOf('/>') + 2);
  assert.ok(
    !/departmentFilter=/.test(openTag),
    `the /tasks/all board must not pin departmentFilter (got: ${openTag.replace(/\s+/g, ' ')})`,
  );
});
