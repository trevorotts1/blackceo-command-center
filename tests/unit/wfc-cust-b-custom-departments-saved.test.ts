/**
 * wfc-cust-b-custom-departments-saved.test.ts — DEC6 CUST-B (fixes CUST-2, UX-2).
 *
 * THE BUG THIS PREVENTS: "Add a department" lived entirely in page memory
 * (`useState<CustomDept[]>`). The list was never sent to the server, so a reload
 * — or the next step of the interview — lost everything the owner had added.
 * The board is the only screen the owner uses to say which teams she needs, so a
 * lost addition is a lost custom team in the built workforce.
 *
 * THE FIX: a custom department is saved through the NORMAL answer route under
 * the new registry question `custom_departments` (CUST-A), and the board's list
 * is LOADED BACK from the server's answers read (`GET /api/interview/answers`,
 * which reads the canonical transcript). Nothing lives in page memory alone:
 *
 *   • add    → POST /api/interview/answer {questionId:'custom_departments',
 *              answer:'<the whole list, one per line>'}, then re-read answers;
 *   • reload → the saved lines come back from the answers read, so the cards
 *              are on screen without the owner retyping anything;
 *   • remove → the same POST with the line gone; after a reload the card is gone.
 *
 * PROOF SHAPE: real render of the REAL DepartmentBoard against a fake server
 * that keeps the answers read consistent with the writes it receives (so
 * "reload" means a fresh mount reading only what the server holds). A failing
 * run before the change and a passing run after are saved in the lane folder.
 *
 * Runs under the Node test runner (the file the whole CI already executes):
 *   HOME=$(mktemp -d) node --import tsx --test \
 *     tests/unit/wfc-cust-b-custom-departments-saved.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

/* -------------------------------------------------------------------------- */
/* a browser the real component can render in                                  */
/* -------------------------------------------------------------------------- */

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
});
const g = globalThis as unknown as Record<string, unknown>;
for (const key of [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLButtonElement',
  'SVGElement',
  'Event',
  'CustomEvent',
  'MutationObserver',
  'DocumentFragment',
  'DOMParser',
  'CSS',
  'IntersectionObserver',
  'ResizeObserver',
]) {
  const value = (dom.window as unknown as Record<string, unknown>)[key];
  if (value !== undefined) g[key] = value;
}
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.requestAnimationFrame = (cb: FrameRequestCallback) =>
  setTimeout(() => cb(Date.now()), 0) as unknown as number;
g.cancelAnimationFrame = (id: number) => clearTimeout(id);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/* -------------------------------------------------------------------------- */
/* the fake server — the ONE answer store, shared by every mount ("reload")     */
/* -------------------------------------------------------------------------- */

interface StoredAnswer {
  questionId: string;
  answer: string;
}

/** What the server holds. A fresh mount may see ONLY this. */
const storedAnswers: StoredAnswer[] = [];

/** Every request the component made, in order (asserted on, never guessed). */
const requests: { method: string; url: string; body?: string }[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const EMPTY_CATALOG = {
  source: 'test',
  naming_map_version: 'test',
  mandatory_count: 0,
  mandatory: [],
  universal_primary_count: 0,
  universal_primary_vertical: [],
  floor: 10,
};

const COMPLETE_STATE = {
  ok: true,
  decisionCoverage: {
    complete: true,
    expected: [],
    covered: [],
    missing: [],
    declined: [],
    rejections: [],
  },
  flags: {
    genuineTranscriptReady: true,
    decisionCoverageComplete: true,
    noUnprovenancedDeclines: true,
  },
};

let fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? init.body : undefined;
  requests.push({ method, url, body });

  if (url.includes('/api/interview/canonical-departments')) return json(EMPTY_CATALOG);
  if (url.includes('/api/interview/state')) return json(COMPLETE_STATE);

  if (url.includes('/api/interview/answers') && method === 'GET') {
    // The real route groups transcript blocks; the board only needs the rows.
    return json({
      groups: storedAnswers.length
        ? [
            {
              phase: 'team',
              label: 'Your team',
              answers: storedAnswers.map((a, i) => ({
                id: String(i + 1),
                questionId: a.questionId,
                question: 'Is there a team you need that is not on this list?',
                answer: a.answer,
                editable: true,
              })),
            },
          ]
        : [],
      skipped: [],
    });
  }

  if (url.includes('/api/interview/answer') && method === 'POST') {
    const parsed = JSON.parse(body ?? '{}') as { questionId?: string; answer?: string };
    if (!parsed.questionId || !parsed.answer) return json({ error: 'invalid_request' }, 400);
    const existing = storedAnswers.find((a) => a.questionId === parsed.questionId);
    const next = { questionId: parsed.questionId, answer: parsed.answer };
    if (existing) existing.answer = next.answer;
    else storedAnswers.push(next);
    return json({ ok: true, accepted: true, appended: true, questionId: parsed.questionId });
  }

  if (url.includes('/api/interview/decision') && method === 'POST') {
    return json({ ok: true });
  }

  return json({ ok: true });
};

g.fetch = (input: unknown, init?: RequestInit) =>
  fetchImpl(String(input), init);

/* -------------------------------------------------------------------------- */
/* render helpers                                                              */
/* -------------------------------------------------------------------------- */

type ReactModule = typeof import('react');
type ClientModule = typeof import('react-dom/client');

async function mountBoard(): Promise<{
  React: ReactModule;
  root: { unmount: () => void };
  container: HTMLElement;
}> {
  const React = await import('react');
  const { createRoot } = (await import('react-dom/client')) as ClientModule;
  const { default: DepartmentBoard } = await import(
    '../../src/components/interview/DepartmentBoard'
  );
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(DepartmentBoard, { autoLoad: true }));
  });
  // Let the initial catalog + state + answers reads settle.
  await React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  return { React, root, container };
}

async function unmountBoard(
  React: ReactModule,
  root: { unmount: () => void },
  container: HTMLElement,
): Promise<void> {
  await React.act(async () => {
    root.unmount();
  });
  container.remove();
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll('button'));
  const found = buttons.find((b) => (b.textContent ?? '').trim().includes(text));
  assert.ok(found, `expected a button containing "${text}"; buttons: ${buttons
    .map((b) => (b.textContent ?? '').trim())
    .join(' | ')}`);
  return found as HTMLButtonElement;
}

/** Type into the add control's name field the way a browser does. */
async function typeInto(
  React: ReactModule,
  input: HTMLInputElement,
  value: string,
): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value',
  )?.set;
  await React.act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

/** Press "Add a department" and hand back the name field it opens. */
async function openAddControl(
  React: ReactModule,
  container: HTMLElement,
): Promise<HTMLInputElement> {
  await React.act(async () => {
    buttonByText(container, 'Add a department').click();
  });
  const input = container.querySelector('input');
  assert.ok(input, 'the add control opened a name field');
  return input as HTMLInputElement;
}

/** Press Add and let the save land. */
async function pressAdd(React: ReactModule, container: HTMLElement): Promise<void> {
  await React.act(async () => {
    buttonByText(container, 'Add').click();
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}

/* -------------------------------------------------------------------------- */
/* the proof                                                                   */
/* -------------------------------------------------------------------------- */

test('add a department, reload, it is still there; remove it, reload, it is gone', async () => {
  // ── 1. add ────────────────────────────────────────────────────────────────
  const first = await mountBoard();
  try {
    const input = await openAddControl(first.React, first.container);
    await typeInto(first.React, input, 'Grant Writing');
    await pressAdd(first.React, first.container);
    assert.ok(
      (first.container.textContent ?? '').includes('Grant Writing'),
      'the new department is on screen',
    );

    const writes = requests.filter(
      (r) => r.method === 'POST' && r.url.includes('/api/interview/answer'),
    );
    assert.equal(writes.length, 1, 'adding saves through the normal answer route');
    const body = JSON.parse(writes[0].body ?? '{}') as {
      questionId?: string;
      answer?: string;
    };
    assert.equal(
      body.questionId,
      'custom_departments',
      'it is saved under the new question id',
    );
    assert.match(body.answer ?? '', /Grant Writing/, 'the whole list is sent');
  } finally {
    await unmountBoard(first.React, first.root, first.container);
  }

  // ── 2. reload (fresh mount; only what the server holds can appear) ───────
  const second = await mountBoard();
  try {
    assert.ok(
      (second.container.textContent ?? '').includes('Grant Writing'),
      'after a reload the added department is loaded back from the server',
    );

    // ── 3. remove, then reload ────────────────────────────────────────────
    await second.React.act(async () => {
      const remove = Array.from(second.container.querySelectorAll('button')).find((b) =>
        (b.getAttribute('aria-label') ?? '').includes('Remove Grant Writing'),
      );
      assert.ok(remove, 'the saved department offers its Remove control');
      (remove as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    assert.ok(
      !(second.container.textContent ?? '').includes('Grant Writing'),
      'the removed department is gone from the screen',
    );
    const removeWrites = requests.filter(
      (r) => r.method === 'POST' && r.url.includes('/api/interview/answer'),
    );
    assert.equal(removeWrites.length, 2, 'removing also saves through the answer route');
    const lastBody = JSON.parse(removeWrites[1].body ?? '{}') as { answer?: string };
    assert.doesNotMatch(lastBody.answer ?? '', /Grant Writing/, 'the list no longer carries it');
  } finally {
    await unmountBoard(second.React, second.root, second.container);
  }

  const third = await mountBoard();
  try {
    assert.ok(
      !(third.container.textContent ?? '').includes('Grant Writing'),
      'after a reload the removed department stays gone',
    );
  } finally {
    await unmountBoard(third.React, third.root, third.container);
  }
});
