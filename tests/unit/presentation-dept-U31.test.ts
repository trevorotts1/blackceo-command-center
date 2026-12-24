/**
 * U31 — Command Center: choices (acceptance row U31-AT42).
 *
 * "A decision with 3 picture choices appears on /approvals and on the card;
 * clicking B records B."
 *
 * Drives the REAL approval-requests route handlers, the REAL /approvals page,
 * the REAL approval card and the REAL approvals decision door against an
 * isolated DB and a throwaway temp folder. No network, no real home folder,
 * no paid call, no client box, no watchdog.
 *
 *   node --import tsx --test tests/unit/presentation-dept-U31.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'u31-choices-'));
const TOKEN = 'u31-test-agent-token';
const PLAN = 'ab12cd34'.padEnd(64, 'e');
const QUESTION = "Slide 14 keeps spelling 'Blueprint' wrong. What should I do?";
const PICTURES = [
  'https://cdn.u31.test/choice-a.png',
  'https://cdn.u31.test/choice-b.png',
  'https://cdn.u31.test/choice-c.png',
];

// Set every path and identity BEFORE any app module is imported.
process.env.DATABASE_PATH = path.join(ROOT, 'mission-control.test.db');
process.env.MC_TENANT_REGISTRY_JSON = '{}';
process.env.MC_TENANT_SESSION_SECRET = 'u31-test-session-secret';
process.env.MC_API_TOKEN = TOKEN;
process.env.WEBHOOK_SECRET = 'u31-test-webhook-secret';
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_ROOT = '/nonexistent/u31-openclaw-root';
process.env.HOME = ROOT;
delete process.env.COMPANY_SLUG;
delete process.env.COMPANY_NAME;
delete process.env.CC_PUBLIC_URL;
delete process.env.MC_TENANT_PUBLIC_URL;

// Next's request scope reads globalThis.AsyncLocalStorage (its own server boot
// sets this). The real pages call headers(); the test gives them a request
// scope the same way Next does.
(globalThis as unknown as { AsyncLocalStorage: typeof AsyncLocalStorage }).AsyncLocalStorage = AsyncLocalStorage;

process.on('exit', () => {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup: never masks a test result */
  }
});

function decisionBody(over: Record<string, unknown> = {}) {
  return {
    kind: 'design_board',
    location_id: 'loc_u31',
    action: 'fix_slide',
    object_key: 'deck/slide-14',
    plan_sha256: PLAN,
    title: QUESTION,
    summary: QUESTION,
    choices: [
      { key: 'A', label: 'Use this one, it is close enough', image: PICTURES[0], recommended: true },
      { key: 'B', label: 'Try again', image: PICTURES[1] },
      { key: 'C', label: 'Let me change the words on this slide', image: PICTURES[2] },
    ],
    requested_by: 'presentation-runner',
    ...over,
  };
}

function plainBody(over: Record<string, unknown> = {}) {
  return {
    kind: 'publish',
    location_id: 'loc_u31',
    action: 'publish',
    object_key: 'social:u31-week',
    plan_sha256: PLAN,
    title: 'A plain approval',
    summary: 'A plain approval with no choices.',
    preview: { text: 'Plain preview text.' },
    requested_by: 'social-agent',
    ...over,
  };
}

// Each test gets its own tenant host, so /approvals lists only this test's rows.
interface Tenant {
  host: string;
  owner: string;
  tenantId: string;
  installationId: string;
  cookie: string;
}

const tenants = new Map<string, Tenant>();

async function tenant(tag: string): Promise<Tenant> {
  const existing = tenants.get(tag);
  if (existing) return existing;
  const host = `cc-${tag}.u31.test`;
  const owner = `owner@${tag}.u31.test`;
  const tenantId = `tenant-${tag}`;
  const installationId = `install-${tag}`;
  const registry = JSON.parse(process.env.MC_TENANT_REGISTRY_JSON || '{}') as Record<string, unknown>;
  registry[host] = { tenantId, companyId: 'default', kind: 'self', installationId, subjects: [owner] };
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify(registry);
  const { getDb } = await import('../../src/lib/db');
  getDb();
  const { signTenantGrant } = await import('../../src/lib/auth/tenant-context');
  const jwt = await signTenantGrant({
    purpose: 'session', tenantId, companyId: 'default', subject: owner,
    host, installationId, exp: Date.now() / 1000 + 3600, nonce: `n-${tag}`,
  });
  const t: Tenant = { host, owner, tenantId, installationId, cookie: `mc_tenant_session=${jwt}` };
  tenants.set(tag, t);
  return t;
}

interface AsyncRunnable { run: <T>(store: unknown, fn: () => T) => T }
let nextStorages: { workAsyncStorage: AsyncRunnable; workUnitAsyncStorage: AsyncRunnable } | null = null;

async function storages() {
  if (!nextStorages) {
    const was = await import('next/dist/server/app-render/work-async-storage.external');
    const wuas = await import('next/dist/server/app-render/work-unit-async-storage.external');
    nextStorages = {
      workAsyncStorage: was.workAsyncStorage as unknown as AsyncRunnable,
      workUnitAsyncStorage: wuas.workUnitAsyncStorage as unknown as AsyncRunnable,
    };
  }
  return nextStorages;
}

/** Runs fn inside a Next request scope (headers() + revalidatePath() work). */
async function withRequestScope<T>(t: Tenant, fn: () => Promise<T>, cookie: string = t.cookie): Promise<T> {
  const { workAsyncStorage, workUnitAsyncStorage } = await storages();
  const store = {
    route: '/approvals', forceStatic: false, dynamicShouldError: false,
    incrementalCache: { revalidateTag: () => true }, pendingRevalidatedTags: [],
  };
  const headersValue: Record<string, string> = { host: t.host };
  if (cookie) headersValue.cookie = cookie;
  const unit = { type: 'request', phase: 'action', headers: new Headers(headersValue) };
  return workAsyncStorage.run(store, () => workUnitAsyncStorage.run(unit, fn));
}

function authHeaders(t: Tenant, opts: { bearer?: string; cookie?: string } = {}): Record<string, string> {
  const h: Record<string, string> = { host: t.host, 'content-type': 'application/json' };
  if (opts.bearer) h.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) h.cookie = opts.cookie;
  return h;
}

async function postApproval(t: Tenant, body: unknown, opts: { bearer?: string; cookie?: string } = { bearer: TOKEN }) {
  const { NextRequest } = await import('next/server');
  const { POST } = await import('../../src/app/api/approval-requests/route');
  const request = new NextRequest(`http://${t.host}/api/approval-requests`, {
    method: 'POST', headers: authHeaders(t, opts), body: JSON.stringify(body),
  });
  return POST(request);
}

async function getApprovals(t: Tenant, query = '', opts: { bearer?: string; cookie?: string } = { bearer: TOKEN }) {
  const { NextRequest } = await import('next/server');
  const { GET } = await import('../../src/app/api/approval-requests/route');
  const request = new NextRequest(`http://${t.host}/api/approval-requests${query}`, {
    method: 'GET', headers: authHeaders(t, opts),
  });
  return GET(request);
}

interface ListedRequest {
  request_id: string; status: string; decision_note: string | null; approval_id: string | null;
  preview?: Record<string, unknown>; choices?: Array<{ key: string; label: string; image?: string; recommended?: boolean }>;
}

async function listRequests(t: Tenant, query = '?status=all'): Promise<{ requests: ListedRequest[]; pending_count: number }> {
  return (await getApprovals(t, query)).json() as Promise<{ requests: ListedRequest[]; pending_count: number }>;
}

async function renderApprovalsPage(t: Tenant, cookie: string = t.cookie): Promise<string> {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: ApprovalsPage } = await import('../../src/app/approvals/page');
  const element = await withRequestScope(t, async () => ApprovalsPage(), cookie);
  return renderToStaticMarkup(element);
}

async function renderApprovalDetail(t: Tenant, requestId: string, cookie: string = t.cookie): Promise<string> {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: Page } = await import('../../src/app/approvals/[requestId]/page');
  const element = await withRequestScope(t, async () => Page({ params: Promise.resolve({ requestId }) }), cookie);
  return renderToStaticMarkup(element);
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** Every line a person can read: tags stripped, entities decoded. */
function visibleText(html: string): string {
  return decodeEntities(html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** Minimal browser globals for the one real-click test (jsdom). */
async function setupDom(t: Tenant): Promise<{ root: HTMLElement; restore: () => void }> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `http://${t.host}/approvals` });
  const win = dom.window as unknown as Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const define = (key: string, value: unknown) => {
    if (!previous.has(key)) previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of [
    'window', 'document', 'HTMLElement', 'HTMLButtonElement', 'Node', 'Element', 'Event',
    'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage',
  ]) {
    if (win[key] !== undefined) define(key, win[key]);
  }
  try {
    define('navigator', win.navigator);
  } catch {
    /* Node's own navigator stays if it cannot be replaced */
  }
  define('requestAnimationFrame', (cb: (time: number) => void) => setTimeout(() => cb(Date.now()), 0));
  define('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  define('IS_REACT_ACT_ENVIRONMENT', true);
  return {
    root: dom.window.document.getElementById('root') as unknown as HTMLElement,
    restore: () => {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as unknown as Record<string, unknown>)[key];
      }
    },
  };
}

// ---------------------------------------------------------------------------
// U31-AT42 (1) — a choices list on approval requests
// ---------------------------------------------------------------------------

test('U31-AT42 approval requests carry choices: 3 picture choices come back; bad choices are refused', async () => {
  const t = await tenant('choices');
  const posted = decisionBody({ object_key: 'choices-roundtrip' });
  const res = await postApproval(t, posted);
  assert.equal(res.status, 201);
  const made = (await res.json()) as ListedRequest;
  assert.equal(made.status, 'pending');
  assert.deepEqual(made.choices, posted.choices, 'the three picture choices come back on the created request');
  assert.equal('choices' in (made.preview ?? {}), false, 'the API lifts choices out of preview');

  const listed = await listRequests(t, '?status=pending');
  const fromList = listed.requests.find((r) => r.request_id === made.request_id);
  assert.ok(fromList, 'the decision is listed for the agent to poll');
  assert.deepEqual(fromList.choices, posted.choices);
  assert.ok(listed.pending_count >= 1);

  // A retry of the same request keeps the first stored choices.
  const replayRes = await postApproval(t, decisionBody({ object_key: 'choices-roundtrip', choices: [{ key: 'X', label: 'Changed later' }] }));
  assert.equal(replayRes.status, 200);
  const replay = (await replayRes.json()) as ListedRequest & { replayed?: boolean };
  assert.equal(replay.request_id, made.request_id);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.choices, posted.choices, 'the first stored choices win');

  // A plain request with no choices is unchanged.
  const plainRes = await postApproval(t, plainBody({ object_key: 'choices-plain' }));
  assert.equal(plainRes.status, 201);
  const plain = (await plainRes.json()) as ListedRequest;
  assert.equal('choices' in plain, false);

  // Bad choice lists are refused at the door.
  const cases: Array<[string, Record<string, unknown>]> = [
    ['five choices', { choices: Array.from({ length: 5 }, (_, i) => ({ key: `K${i}`, label: `Choice ${i}` })) }],
    ['duplicate keys', { choices: [{ key: 'A', label: 'One' }, { key: 'A', label: 'Two' }] }],
    ['script picture link', { choices: [{ key: 'A', label: 'One', recommended: true, image: 'javascript:alert(1)' }] }],
    ['insecure picture link', { choices: [{ key: 'A', label: 'One', recommended: true, image: 'http://insecure.test/a.png' }] }],
    ['unknown choice field', { choices: [{ key: 'A', label: 'One', secret: 1 }] }],
    ['two recommended choices', { choices: [{ key: 'A', label: 'One', recommended: true }, { key: 'B', label: 'Two', recommended: true }] }],
    ['empty list', { choices: [] }],
    ['not a list', { choices: 'A' }],
  ];
  for (const [label, over] of cases) {
    const bad = await postApproval(t, decisionBody({ object_key: `bad-${label.replace(/\s+/g, '-')}`, ...over }));
    assert.equal(bad.status, 400, `${label} is refused`);
    assert.equal(((await bad.json()) as { error: string }).error, 'invalid_choices', label);
  }

  // The agent door is unchanged: the owner session still cannot register one.
  const refusal = await postApproval(t, decisionBody({ object_key: 'choices-owner-cannot-register' }), { cookie: t.cookie });
  assert.equal(refusal.status, 403);
});

// ---------------------------------------------------------------------------
// U31-AT42 (2) — it appears on /approvals
// ---------------------------------------------------------------------------

test('U31-AT42 /approvals shows the decision with its 3 picture choices and buttons', async () => {
  const t = await tenant('page');
  const made = (await (await postApproval(t, decisionBody({ object_key: 'page-decision' }))).json()) as ListedRequest;
  const plain = (await (await postApproval(t, plainBody({ object_key: 'page-plain' }))).json()) as ListedRequest & { title?: string };
  assert.ok(made.request_id);
  assert.ok(plain.request_id);

  const html = await renderApprovalsPage(t);
  assert.ok(html.includes('data-testid="approval-decisions"'), 'the decisions section is on /approvals');
  assert.ok(html.includes('data-testid="approval-card"'), 'the decision is shown as a full approval card');
  assert.equal((html.match(/data-testid="decision-choice-/g) ?? []).length, 3, 'one button per choice');
  for (const key of ['A', 'B', 'C']) {
    assert.ok(html.includes(`data-testid="decision-choice-${key}"`), `button for choice ${key}`);
  }
  assert.equal((html.match(/data-recommended="true"/g) ?? []).length, 1, 'only the recommended choice is marked');
  assert.equal((html.match(/>Recommended</g) ?? []).length, 1);
  for (const picture of PICTURES) {
    assert.ok(html.includes(`src="${picture}"`), `picture ${picture} is shown as a picture`);
  }
  const visible = visibleText(html);
  assert.ok(visible.includes(QUESTION), 'the question is on the page');
  assert.ok(visible.includes('Use this one, it is close enough'));
  assert.ok(visible.includes('Try again'));
  assert.ok(visible.includes('Let me change the words on this slide'));
  assert.ok(visible.includes('Needs you'), 'a pending decision reads "Needs you"');
  assert.ok(visible.includes('A plain approval'), 'a plain approval still appears on the same page');

  // The plain approval keeps its old "waiting" row (no choice buttons).
  const attentionRow = html.slice(html.indexOf('data-testid="attention-list"'));
  assert.ok(attentionRow.includes('data-testid="attention-row"'));
  assert.equal(attentionRow.includes('decision-choice-'), false);

  // Signed out: the page asks for sign-in and shows nothing of the decision.
  const signedOut = await renderApprovalsPage(t, '');
  assert.ok(signedOut.includes('Sign in'));
  assert.equal(visibleText(signedOut).includes(QUESTION), false);
});

// ---------------------------------------------------------------------------
// U31-AT42 (3) — it appears on the card (/approvals/<id> → ApprovalCard)
// ---------------------------------------------------------------------------

test('U31-AT42 the card shows the decision with its 3 picture choices and buttons; labels stay text', async () => {
  const t = await tenant('card');
  const made = (await (await postApproval(t, decisionBody({ object_key: 'card-decision' }))).json()) as ListedRequest;
  const html = await renderApprovalDetail(t, made.request_id);
  assert.ok(html.includes('data-testid="approval-card"'));
  assert.ok(html.includes('data-testid="decision-choices"'));
  assert.equal((html.match(/data-testid="decision-choice-/g) ?? []).length, 3);
  assert.equal((html.match(/data-recommended="true"/g) ?? []).length, 1);
  for (const picture of PICTURES) {
    assert.ok(html.includes(`src="${picture}"`));
  }
  const visible = visibleText(html);
  assert.ok(visible.includes(QUESTION));
  assert.ok(visible.includes('Use this one, it is close enough'));
  assert.ok(visible.includes('Try again'));
  assert.ok(visible.includes('Let me change the words on this slide'));
  assert.ok(visible.includes('Recommended'));
  assert.ok(visible.includes('Needs you'));

  // Agent-supplied labels are text, never markup.
  const xss = (await (await postApproval(t, decisionBody({
    object_key: 'card-xss',
    choices: [
      { key: 'A', label: '<script>alert(1)</script>', recommended: true },
      { key: 'B', label: 'Try again' },
      { key: 'C', label: 'Change the words' },
    ],
  }))).json()) as ListedRequest;
  const xssHtml = await renderApprovalDetail(t, xss.request_id);
  assert.equal(xssHtml.includes('<script>alert(1)</script>'), false, 'a label cannot inject markup');
  assert.ok(xssHtml.includes('&lt;script&gt;'));
});

// ---------------------------------------------------------------------------
// U31-AT42 (4) — clicking B records B
// ---------------------------------------------------------------------------

test('U31-AT42 clicking B on the card records B through the approvals decision door; first answer wins', async () => {
  const t = await tenant('click');
  const made = (await (await postApproval(t, decisionBody({ object_key: 'click-record-b' }))).json()) as ListedRequest & {
    choices: Array<{ key: string; label: string; image?: string; recommended?: boolean }>;
  };
  const { submitApprovalDecision } = await import('../../src/app/approvals/actions');
  const decide = (requestId: string, decision: 'approve' | 'request_changes', note: string) =>
    withRequestScope(t, () => submitApprovalDecision(requestId, decision, note));

  const dom = await setupDom(t);
  try {
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { DecisionButtons } = await import('../../src/components/approvals/DecisionButtons');
    const root = createRoot(dom.root);
    // The real button component with its default decision door, clicked inside a
    // Next request scope (the browser the owner uses).
    await withRequestScope(t, async () => {
      await React.act(async () => {
        root.render(React.createElement(DecisionButtons, { requestId: made.request_id, choices: made.choices }));
      });
      const buttonB = dom.root.querySelector('[data-testid="decision-choice-B"]') as HTMLButtonElement | null;
      assert.ok(buttonB, 'choice B button is on the card');
      assert.ok(dom.root.querySelector('[data-testid="decision-choice-A"]'));
      assert.ok(dom.root.querySelector('[data-testid="decision-choice-C"]'));

      await React.act(async () => {
        buttonB.click();
      });
      let statusText = '';
      for (let i = 0; i < 100; i += 1) {
        const el = dom.root.querySelector('[role="status"]');
        statusText = el ? el.textContent ?? '' : '';
        if (statusText.includes('B')) break;
        await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      }
      assert.equal(statusText, 'Your answer: B.');
      await React.act(async () => { root.unmount(); });
    });
  } finally {
    dom.restore();
  }

  // The approvals system recorded B, not A or C.
  const stored = await listRequests(t, '?status=all');
  const record = stored.requests.find((r) => r.request_id === made.request_id);
  assert.ok(record);
  assert.equal(record.status, 'approved');
  assert.equal(record.decision_note, 'B');
  assert.match(String(record.approval_id), /^[0-9a-f-]{36}$/);

  // The card now says "Already answered: B." and shows no buttons.
  const answeredHtml = await renderApprovalDetail(t, made.request_id);
  assert.ok(answeredHtml.includes('data-testid="approval-answered"'));
  assert.ok(visibleText(answeredHtml).includes('Already answered: B.'));
  assert.equal(answeredHtml.includes('data-testid="decision-choice-'), false, 'no buttons once answered');
  assert.ok(answeredHtml.includes(`src="${PICTURES[0]}"`), 'the choices (pictures) are still shown');

  // First answer wins: answering again never replaces B.
  const repeat = await decide(made.request_id, 'approve', 'A');
  assert.equal(repeat.ok, true, 'an idempotent repeat returns the stored answer');
  const afterRepeat = (await listRequests(t, '?status=all')).requests.find((r) => r.request_id === made.request_id);
  assert.equal(afterRepeat?.decision_note, 'B', 'A was not recorded; B stays the answer');
  const otherWay = await decide(made.request_id, 'request_changes', 'A');
  assert.equal(otherWay.ok, false);
  assert.equal(otherWay.error, 'This was already answered.');
  const after = (await listRequests(t, '?status=all')).requests.find((r) => r.request_id === made.request_id);
  assert.equal(after?.status, 'approved');
  assert.equal(after?.decision_note, 'B');

  // What the person reads has no path and no rule code.
  const text = visibleText(answeredHtml) + ' ' + visibleText(await renderApprovalsPage(t));
  assert.equal(/(?:\/Users\/|\/Volumes\/|\/tmp\/|\/var\/|~\/|\/api\/)/.test(text), false, 'no path in visible text');
  assert.equal(/\b(?:AF|P\d+(?:\.\d+)?)(?:-[A-Z0-9]+)+\b/.test(text), false, 'no rule code in visible text');
});

// ---------------------------------------------------------------------------
// cc-mainmerge-1 (a) — on the isolated Ad to Text host, a request carrying an
// added `choices` field is refused by main's strict check before ours runs.
// ---------------------------------------------------------------------------

test('cc-mainmerge-1 isolated host: a request with choices is refused 403 and nothing is stored', async () => {
  const t = await tenant('isolated-choices');
  process.env.AD_TO_TEXT_ISOLATED_HOST = '1';
  let res: Awaited<ReturnType<typeof postApproval>>;
  try {
    res = await postApproval(t, decisionBody({ object_key: 'isolated-choices' }));
  } finally {
    delete process.env.AD_TO_TEXT_ISOLATED_HOST;
  }
  assert.equal(res.status, 403, 'the isolated-host check refuses the extra choices field');
  assert.equal(((await res.json()) as { error: string }).error, 'pilot_scope_required');
  const listed = await listRequests(t, '?status=all');
  assert.equal(listed.requests.length, 0, 'nothing was stored');
  assert.equal(listed.pending_count, 0);
});

// ---------------------------------------------------------------------------
// cc-mainmerge-1 (b) — a mirrored request that carries choices gets main's
// mirror form, status words and data-mirrored, never our choice buttons.
// ---------------------------------------------------------------------------

test('cc-mainmerge-1 mirrored with choices: the mirror form shows, not our choice buttons', async () => {
  const t = await tenant('mirror-choices');
  const res = await postApproval(t, decisionBody({
    object_key: 'mirror-choices',
    preview: { text: 'Mirrored preview.', links: [{ label: 'Open in Funnel Studio', url: 'https://app.u31.test' }] },
  }));
  assert.equal(res.status, 201);
  const made = (await res.json()) as ListedRequest;
  assert.ok(made.request_id);
  assert.ok(made.choices && made.choices.length === 3, 'the request does carry choices');
  const html = await renderApprovalDetail(t, made.request_id);
  assert.ok(html.includes('data-mirrored="true"'), 'the card is marked mirrored');
  assert.ok(html.includes('data-testid="mirror-decision-form"'), "main's mirror form shows");
  assert.ok(html.includes('data-testid="approval-status"'), 'the status label keeps its test id');
  assert.ok(visibleText(html).includes('Waiting for you'), "main's status word shows");
  assert.equal(html.includes('data-testid="decision-choice-'), false, 'our choice buttons do not show');
  assert.equal(visibleText(html).includes('Needs you'), false, "our decision badge does not show");
  assert.ok(visibleText(html).includes('Your answer goes to Funnel Studio once.'), "main's mirror line shows");
});
