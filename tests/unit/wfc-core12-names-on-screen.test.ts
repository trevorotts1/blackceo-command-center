/**
 * wfc-core12-names-on-screen.test.ts — DEC6 CORE-12 (requirement 3, on the screen).
 *
 * THE GAP THIS PREVENTS: CORE-11 adds an optional `agent_names` question to the
 * registry ("Want to give your team leaders names? ... Marketing: Tom"). The
 * registry alone does nothing a person can use — the team screen has to show
 * one line per kept department (plus the CEO), an empty box each, and a Skip
 * button, and the typed names have to survive a reload.
 *
 * THE FIX: QuestionCard renders `agent_names` (published on the team screen's
 * `next` payload as an inline question, `askedWith: department_review`) as the
 * names panel. Each kept department from the same canonical catalog the board
 * uses gets one labelled box; the CEO gets one at the end. Continue saves the
 * whole list through the normal answer route as "Label: name, Label: name"
 * (the exact shape CORE-11's gate reads), and Skip uses the existing skip
 * route, which stores nothing.
 *
 * PROOF SHAPE: the REAL QuestionCard is mounted against a fake server that
 * keeps the answer store consistent with the writes it receives, so "reload"
 * means a fresh mount reading only what the server holds.
 *
 * Runs under the Node test runner the CI already executes:
 *   HOME=$(mktemp -d) node --import tsx --test \
 *     tests/unit/wfc-core12-names-on-screen.test.ts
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
/* the fake server — one answer store, shared by every mount ("reload")        */
/* -------------------------------------------------------------------------- */

interface StoredAnswer {
  questionId: string;
  answer: string;
}

const storedAnswers: StoredAnswer[] = [];
const requests: { method: string; url: string; body?: string }[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Two kept departments plus one the owner removed. */
const CATALOG = {
  source: 'test',
  naming_map_version: 'test',
  mandatory_count: 2,
  mandatory: [
    { id: 'marketing-growth', display_name: 'Marketing & Growth', one_liner: 'Leads.' },
    { id: 'sales-partnerships', display_name: 'Sales & Partnerships', one_liner: 'Deals.' },
  ],
  universal_primary_count: 0,
  universal_primary_vertical: [],
  floor: 10,
  groups: [
    { id: 'marketing-growth', label: 'Marketing & Growth', specialties: [] },
    { id: 'sales-partnerships', label: 'Sales & Partnerships', specialties: [] },
    { id: 'finance-legal', label: 'Finance & Legal', specialties: [] },
  ],
};

/** The board's /state read: finance-legal was declined, so it is NOT kept. */
const STATE = {
  ok: true,
  decisionCoverage: {
    complete: true,
    expected: ['marketing-growth', 'sales-partnerships', 'finance-legal'],
    covered: ['marketing-growth', 'sales-partnerships'],
    missing: [],
    declined: ['finance-legal'],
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

  if (url.includes('/api/interview/canonical-departments')) return json(CATALOG);
  if (url.includes('/api/interview/state')) return json(STATE);

  if (url.includes('/api/interview/answers') && method === 'GET') {
    return json({
      groups: storedAnswers.length
        ? [
            {
              phase: 'team',
              label: 'Your team',
              answers: storedAnswers.map((a, i) => ({
                id: String(i + 1),
                questionId: a.questionId,
                question: 'Want to give your team leaders names?',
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
    if (existing) existing.answer = parsed.answer;
    else storedAnswers.push({ questionId: parsed.questionId, answer: parsed.answer });
    return json({ ok: true, accepted: true, appended: true, questionId: parsed.questionId });
  }

  if (url.includes('/api/interview/skip') && method === 'POST') {
    // The gate records a skip and answers nothing else; nothing is stored.
    return json({ next: { done: true } });
  }

  if (url.includes('/api/interview/decision') && method === 'POST') return json({ ok: true });
  return json({ ok: true });
};

g.fetch = (input: unknown, init?: RequestInit) => fetchImpl(String(input), init);

/* -------------------------------------------------------------------------- */
/* render helpers                                                              */
/* -------------------------------------------------------------------------- */

type ReactModule = typeof import('react');

const TEAM_QUESTION = {
  id: 'department_review',
  prompt: 'Here is your team. Keep it all, or remove what you do not need.',
  section: 'team',
  kind: 'board',
  required: true,
};

async function mountTeamScreen(): Promise<{
  React: ReactModule;
  root: { unmount: () => void };
  container: HTMLElement;
}> {
  const React = await import('react');
  const { createRoot } = (await import('react-dom/client')) as typeof import('react-dom/client');
  const { default: QuestionCard } = await import('../../src/components/interview/QuestionCard');
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await React.act(async () => {
    root.render(
      React.createElement(QuestionCard, {
        question: TEAM_QUESTION,
        onAnswered: () => {},
        onSkipped: () => {},
        onOutOfOrder: () => {},
      }),
    );
  });
  // Let the board's catalog + state reads and the card's name read settle.
  await React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
  });
  return { React, root, container };
}

async function unmount(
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
  const found = buttons.find((b) => (b.textContent ?? '').trim() === text)
    ?? buttons.find((b) => (b.textContent ?? '').trim().includes(text));
  assert.ok(
    found,
    `expected a button containing "${text}"; buttons: ${buttons
      .map((b) => (b.textContent ?? '').trim())
      .join(' | ')}`,
  );
  return found as HTMLButtonElement;
}

/** The names panel's input for one label (labelled by aria-label). */
function nameBox(container: HTMLElement, label: string): HTMLInputElement {
  const input = Array.from(container.querySelectorAll('input')).find((i) =>
    (i.getAttribute('aria-label') ?? '').includes(label),
  );
  assert.ok(
    input,
    `expected a name box for "${label}"; inputs: ${Array.from(container.querySelectorAll('input'))
      .map((i) => i.getAttribute('aria-label') ?? '(none)')
      .join(' | ')}`,
  );
  return input as HTMLInputElement;
}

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

/* -------------------------------------------------------------------------- */
/* the proof                                                                   */
/* -------------------------------------------------------------------------- */

test('one line per kept department and the CEO; two names reload; Skip stores nothing', async () => {
  const first = await mountTeamScreen();
  try {
    // ── one line per KEPT department, plus the CEO ─────────────────────────
    assert.ok(nameBox(first.container, 'Marketing & Growth'), 'the kept Marketing line is there');
    assert.ok(nameBox(first.container, 'Sales & Partnerships'), 'the kept Sales line is there');
    assert.ok(nameBox(first.container, 'CEO'), 'the CEO has a line');
    const inputs = Array.from(first.container.querySelectorAll('input')).filter((i) =>
      (i.getAttribute('aria-label') ?? '').startsWith('Name for '),
    );
    assert.equal(inputs.length, 3, 'exactly the two kept departments and the CEO');
    assert.ok(
      !Array.from(first.container.querySelectorAll('input')).some((i) =>
        (i.getAttribute('aria-label') ?? '').includes('Finance & Legal'),
      ),
      'a removed department gets no box',
    );

    // ── type two names, Continue ──────────────────────────────────────────
    await typeInto(first.React, nameBox(first.container, 'Marketing & Growth'), 'Tom');
    await typeInto(first.React, nameBox(first.container, 'Sales & Partnerships'), 'Ana');
    await first.React.act(async () => {
      buttonByText(first.container, 'Save names').click();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    const writes = requests.filter(
      (r) => r.method === 'POST' && r.url.includes('/api/interview/answer'),
    );
    assert.equal(writes.length, 1, 'Continue saves through the normal answer route');
    const body = JSON.parse(writes[0].body ?? '{}') as { questionId?: string; answer?: string };
    assert.equal(body.questionId, 'agent_names', 'saved under the CORE-11 question id');
    assert.match(body.answer ?? '', /Marketing & Growth: Tom/, 'the Marketing name is in the answer');
    assert.match(body.answer ?? '', /Sales & Partnerships: Ana/, 'the Sales name is in the answer');
    assert.doesNotMatch(body.answer ?? '', /Finance & Legal/, 'a removed department is never named');
  } finally {
    await unmount(first.React, first.root, first.container);
  }

  // ── reload: a fresh mount sees only what the server holds ──────────────
  const second = await mountTeamScreen();
  try {
    assert.equal(nameBox(second.container, 'Marketing & Growth').value, 'Tom', 'Tom reloads');
    assert.equal(nameBox(second.container, 'Sales & Partnerships').value, 'Ana', 'Ana reloads');
    assert.equal(nameBox(second.container, 'CEO').value, '', 'an unnamed line is empty');

    // ── Skip moves on with nothing stored ─────────────────────────────────
    const before = storedAnswers.length;
    const skipsBefore = requests.filter((r) => r.url.includes('/api/interview/skip')).length;
    await second.React.act(async () => {
      buttonByText(second.container, 'Skip').click();
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    assert.equal(
      requests.filter((r) => r.url.includes('/api/interview/skip')).length,
      skipsBefore + 1,
      'Skip goes through the existing skip route',
    );
    assert.equal(
      storedAnswers.filter((a) => a.questionId === 'agent_names').length,
      before === 0 ? 0 : 1,
      'Skip changed no stored answer',
    );
    assert.equal(
      requests.filter(
        (r) => r.method === 'POST' && r.url.includes('/api/interview/answer')
          && (r.body ?? '').includes('agent_names'),
      ).length,
      1,
      'no second names write happened',
    );
  } finally {
    await unmount(second.React, second.root, second.container);
  }
});
