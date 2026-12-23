/**
 * funnel-runs-view.test.ts: F54, the campaign view.
 *
 * Renders the real components over the real route handlers and server reads, on an
 * isolated database with made-up records. No browser, no credential, no provider.
 * Each test name carries the acceptance row it proves.
 */
delete process.env.DISABLE_UFA_TICK;
delete process.env.FUNNEL_BOARD_DISABLED;
delete process.env.WEBHOOK_SECRET;
delete process.env.CC_WEBHOOK_SECRET;
delete process.env.OPENCLAW_PLATFORM;
delete process.env.PROJECTS_PATH;

import 'next/dist/server/node-environment-baseline'; // before any Next module, so headers() finds a request scope
import './_isolated-db'; // must stay the first import that can reach the database

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { NextRequest } from 'next/server';
import { getDb, queryAll, run } from '../../src/lib/db';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { countAttention, listAttention } from '../../src/lib/attention';
import { createClient, SELECTED_CLIENT_COOKIE } from '../../src/lib/clients';
import { recordAlert, recordDecision, recordFunnelApproval, recordReportReceipt, saveDestination } from '../../src/lib/funnel-runs';
import { FUNNEL_MENU_LABEL, FUNNEL_MENU_SHOW_RULE, FUNNEL_OPEN_PATH_PREFIX, funnelOpenPath } from '../../src/lib/funnel-surfaces';
import { STATUS_PILL_LABELS } from '../../src/lib/board-labels';
import { checkPlainMessage, readingGrade } from '../../src/lib/plain-message';
import * as records from '../../src/components/funnel-runs/records';
import { POST as registerPOST } from '../../src/app/api/funnel-runs/route';
import { GET as readGET } from '../../src/app/api/funnel-runs/[id]/route';
import { POST as eventsPOST } from '../../src/app/api/funnel-runs/[id]/events/route';
import { POST as actionsPOST } from '../../src/app/api/funnel-runs/[id]/actions/route';
import { GET as reportsGET } from '../../src/app/api/funnel-runs/[id]/reports/route';
import { GET as previewGET } from '../../src/app/api/files/preview/route';
import { resolveRouteFixture } from '../../scripts/responsive-route-inventory.mjs';

const SRC = path.resolve(__dirname, '..', '..', 'src');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'f54-work-'));
process.env.WORKSPACE_BASE_PATH = WORK;
process.env.OPENCLAW_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'f54-no-engine-'));
test.after(() => {
  for (const dir of [WORK, process.env.OPENCLAW_ROOT!]) fs.rmSync(dir, { recursive: true, force: true });
});

// ── Two clients and their owners ────────────────────────────────────────────

const OWNER = 'owner@client.test';
interface Tenant { host: string; tenantId: string; companyId: string }
const A: Tenant = { host: 'cc.view-a.test', tenantId: 'tenant-a', companyId: 'company-a' };
const B: Tenant = { host: 'cc.view-b.test', tenantId: 'tenant-b', companyId: 'company-b' };
const EMPTY: Tenant = { host: 'cc.view-c.test', tenantId: 'tenant-c', companyId: 'company-c' };

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify(Object.fromEntries([A, B, EMPTY].map((t) => [
  t.host, { tenantId: t.tenantId, companyId: t.companyId, kind: 'self', installationId: `install-${t.companyId}`, subjects: [OWNER] },
])));
process.env.MC_TENANT_SESSION_SECRET = 'view-test-session-secret';
process.env.MC_API_TOKEN = 'view-test-bearer';

getDb();
for (const { companyId } of [A, B, EMPTY]) {
  const now = new Date().toISOString();
  run('INSERT OR IGNORE INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [companyId, `Name of ${companyId}`, companyId, now, now]);
  run('INSERT OR IGNORE INTO workspaces (id, slug, name, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [`${companyId}-ws`, `${companyId}-ws`, 'Main', companyId, now, now]);
}

const cookieOf = async (t: Tenant) => `mc_tenant_session=${await signTenantGrant({
  purpose: 'session', tenantId: t.tenantId, companyId: t.companyId, subject: OWNER, host: t.host,
  installationId: `install-${t.companyId}`, exp: Date.now() / 1000 + 3600, nonce: randomUUID(),
})}`;

// ── Stored records, written through the engine's own doors ──────────────────

type Dict = Record<string, unknown>;
const at = (id: string) => ({ params: Promise.resolve({ id }) });

async function post(handler: (r: NextRequest) => Promise<Response>, t: Tenant, url: string, body: unknown): Promise<Dict> {
  const answer = await handler(new NextRequest(`http://${t.host}${url}`, {
    method: 'POST', body: JSON.stringify(body), headers: { host: t.host, authorization: `Bearer ${process.env.MC_API_TOKEN}` },
  }));
  const said = (await answer.json()) as Dict;
  assert.ok(answer.status === 200 || answer.status === 201, `${url} answered ${answer.status}: ${JSON.stringify(said)}`);
  return said;
}

async function register(t: Tenant, campaign: Dict = {}): Promise<string> {
  const id = `run-${randomUUID()}`;
  await post(registerPOST, t, '/api/funnel-runs', {
    event_id: `run:${id}`,
    binding_id: 'binding-a',
    campaign: {
      schema_version: '1.0', client_id: t.companyId, workspace_id: `${t.companyId}-ws`, location_id: 'location-a', run_id: id,
      revision: 1, offer_revision: 1, build_state: 'draft', provider_delivery_state: 'absent', experiment_state: 'none',
      working_mode: 'do_it_for_me', ...campaign,
    },
  });
  return id;
}

async function tell(t: Tenant, runId: string, event: Dict): Promise<string> {
  const id = String(event.event_id ?? `ev-${randomUUID()}`);
  await post((r) => eventsPOST(r, at(runId)), t, `/api/funnel-runs/${runId}/events`, {
    schema_version: '1.0', client_id: t.companyId, workspace_id: `${t.companyId}-ws`, location_id: 'location-a', run_id: runId,
    occurred_at: '2026-12-22T14:00:00Z', ...event, event_id: id,
  });
  return id;
}
const step = (over: Dict = {}): Dict => ({ event_type: 'step', step: 'page.design', state: 'now', line: 'Working on the page', ...over });
const card = (over: Dict = {}): Dict => ({
  event_type: 'card', card_kind: 'ad', record: { kind: 'ad_set', id: 'ad-set-1' }, title: 'Your ads', state: 'draft',
  pictures: [], content: {}, next_actions: [], ...over,
});
const alertEvent = (over: Dict = {}): Dict => ({
  event_type: 'alert',
  body: { alert: {
    alert_kind: 'slow_page', page_key: 'solo', state: 'open', repeat_key: 'slow_page:solo',
    first_seen_at: '2026-12-22T10:00:00Z', last_seen_at: '2026-12-22T11:00:00Z', line: 'The page took more than 4 seconds.', ...over,
  } },
});
const destination = (t: Tenant, runId: string, over: Dict = {}): Dict => ({
  schema_version: '1.0', client_id: t.companyId, workspace_id: `${t.companyId}-ws`, location_id: 'location-a', run_id: runId,
  destination_id: 'destination-1', revision: 1, promise_id: 'promise-1', target: { kind: 'page', ref: 'page-1' }, link_version: 1,
  source_precision: 'ad_set', approved_default: { target: { kind: 'page', ref: 'page-1' }, approval_id: null },
  approved_tags: ['solo'], default_page_key: 'main',
  pages: [
    { page_key: 'main', address: 'https://www.example.com/class', rules: {}, state: 'published', versions: [{ version: 'A', revision: 1, page_id: 'page-0' }] },
    { page_key: 'solo', address: null, rules: { audience_tag: 'solo', days: ['mon', 'tue'] }, state: 'draft',
      versions: [{ version: 'A', revision: 3, page_id: 'page-1' }, { version: 'B', revision: 2, page_id: null }] },
  ],
  ...over,
});

function askApproval(t: Tenant, id: string, status = 'pending'): string {
  const now = new Date();
  run(
    `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256, title, summary, preview_json,
       requested_by, status, expires_at, created_at, cap_minor, currency)
     VALUES (?, ?, 'publish', 'location-a', 'page.publish', 'page:solo', ?, 'Put the solo page live', 'One page.', '{}', 'engine', ?, ?, ?, NULL, NULL)`,
    [id, t.tenantId, 'a'.repeat(64), status, new Date(now.getTime() + 7 * 86_400_000).toISOString(), now.toISOString()],
  );
  return id;
}

// ── A page to render into, and the request scope a server action runs in ─────

const dom = new JSDOM('<!doctype html><body></body>', { url: `http://${A.host}/`, pretendToBeVisual: true });
const { document } = dom.window;
const g = globalThis as unknown as Record<string, unknown>;
Object.assign(g, {
  window: dom.window, self: dom.window, document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
});
// react-dom reads it on load. Node has its own from 21 on; GitHub's Node 20 has none.
Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true });

/** Every request the page makes, answered by the real handlers. `down` makes the read routes fail. */
interface Wire { calls: Array<{ method: string; path: string; body: Dict | null }>; down: boolean; headers: Headers }
let wire: Wire = { calls: [], down: false, headers: new Headers() };
g.fetch = async (input: string, init: RequestInit = {}) => {
  const url = new URL(input, `http://${wire.headers.get('host')}`);
  const method = init.method ?? 'GET';
  wire.calls.push({ method, path: url.pathname, body: init.body ? (JSON.parse(String(init.body)) as Dict) : null });
  if (wire.down) throw new TypeError('network down');
  const request = new NextRequest(url, { method, headers: wire.headers, body: init.body as string | undefined });
  const [, id, rest] = /^\/api\/funnel-runs\/([^/]+)(\/\w+)?$/.exec(url.pathname) ?? [];
  if (!id) return Response.json({ error: 'not part of this test' }, { status: 404 });
  const context = at(decodeURIComponent(id));
  return rest === '/actions' ? actionsPOST(request, context) : rest === '/reports' ? reportsGET(request, context) : readGET(request, context);
};

async function inRequest<T>(work: () => Promise<T>): Promise<T> {
  const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
  const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external');
  const { RequestCookies } = await import('next/dist/server/web/spec-extension/cookies');
  const { RequestCookiesAdapter } = await import('next/dist/server/web/spec-extension/adapters/request-cookies');
  const unit = {
    type: 'request', phase: 'render',
    get headers() { return wire.headers; },
    get cookies() { return RequestCookiesAdapter.seal(new RequestCookies(wire.headers)); },
  };
  return workAsyncStorage.run({ route: '/' } as never, () => workUnitAsyncStorage.run(unit as never, work));
}

async function signIn(t: Tenant, extraCookie = ''): Promise<void> {
  wire = { calls: [], down: false, headers: new Headers({ host: t.host, cookie: `${await cookieOf(t)}${extraCookie}` }) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/** Renders an element, runs the checks inside the same request, and unmounts. */
async function onPage(element: () => Promise<React.ReactElement>, checks: (page: Page) => Promise<void> | void): Promise<void> {
  await inRequest(async () => {
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const box = document.createElement('div');
    document.body.appendChild(box);
    const root = createRoot(box);
    const act = async (work: () => void) => { await React.act(async () => { work(); await settle(); }); };
    try {
      const made = await element();
      await React.act(async () => { root.render(made); });
      const firstText = box.textContent ?? '';
      await act(() => undefined);
      await checks({
        box, firstText, act,
        text: () => box.textContent ?? '',
        panel: (name) => box.querySelector(`[data-testid="funnel-${name}"]`)?.textContent ?? '',
        press: (label, within = box) => act(() => {
          const button = [...within.querySelectorAll('button')].find((b) => b.textContent!.includes(label));
          assert.ok(button, `a button that says ${label}`);
          button.click();
        }),
        comeBack: () => act(() => { dom.window.dispatchEvent(new dom.window.Event('focus')); }),
      });
    } finally {
      await React.act(async () => root.unmount());
      box.remove();
    }
  });
}
interface Page {
  box: HTMLElement; firstText: string;
  text: () => string; panel: (name: string) => string;
  act: (work: () => void) => Promise<void>; press: (label: string, within?: Element) => Promise<void>; comeBack: () => Promise<void>;
}

async function onCampaign(t: Tenant, runId: string, checks: (page: Page) => Promise<void> | void, extraCookie = ''): Promise<void> {
  await signIn(t, extraCookie);
  await onPage(async () => {
    const React = await import('react');
    const { FunnelRunView } = await import('../../src/components/funnel-runs/FunnelRunView');
    return React.createElement(FunnelRunView, { runId });
  }, checks);
}

/** A run with every kind of record. */
async function fullRun(t: Tenant): Promise<{ id: string; pageCard: string; approval: string }> {
  const id = await register(t, {
    offer_name: 'Book class', goal: 'Fill the spring book class', build_state: 'verified', provider_delivery_state: 'under_review', experiment_state: 'collecting',
  });
  fs.mkdirSync(path.join(WORK, 'runs', id), { recursive: true });
  fs.writeFileSync(path.join(WORK, 'runs', id, 'solo-phone.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const approval = askApproval(t, `approval-${id}`);
  await tell(t, id, step({ occurred_at: '2026-12-22T09:00:00Z', step: 'offer.confirm', state: 'done', line: 'You confirmed the offer', stage: 'plan', stage_state: 'working', result_ref: 'https://www.example.com/offer' }));
  await tell(t, id, step({ occurred_at: '2026-12-22T09:10:00Z', line: 'Ads are being checked', step: 'ads.write', stage: 'ads', stage_state: 'checking' }));
  await tell(t, id, step({ occurred_at: '2026-12-22T09:20:00Z', state: 'waiting', step: 'page.approve', line: 'Say yes to the solo page', stage: 'pages', stage_state: 'waiting_on_owner', approval_id: approval }));
  const pageCard = await tell(t, id, card({
    occurred_at: '2026-12-22T09:30:00Z', card_kind: 'page', record: { kind: 'page', id: `${id}:solo:A`, revision: 1 }, title: 'The page for solo owners',
    html_file: `runs/${id}/solo.html`, pictures: [{ view: 'phone', file: `runs/${id}/solo-phone.png` }],
  }));
  await tell(t, id, card({ occurred_at: '2026-12-22T09:40:00Z', title: 'Ad one', content: { text: 'Learn to write in six weeks.' }, pictures: [{ view: 'creative', file: `runs/${id}/ad.png` }] }));
  await tell(t, id, { event_type: 'routing', body: { destination: destination(t, id), active_tests: [{ page_key: 'solo', experiment_id: 'exp-1' }] } });
  await tell(t, id, alertEvent());
  await tell(t, id, {
    event_type: 'numbers',
    body: {
      period: { start: '2026-12-14T05:00:00Z', end: '2026-12-21T05:00:00Z' },
      figures: [
        { name: 'registrations', value: 42, count: 42, denominator: 700, currency: null, source: 'Convert & Flow', note: null },
        { name: 'cost_per_registration', value: null, count: null, denominator: 42, currency: null, source: 'the ad account', note: null },
      ],
      freshness: [{ source: 'convert_and_flow', last_good_at: '2026-12-22T14:30:00Z', state: 'fresh' }],
    },
  });
  await tell(t, id, {
    event_type: 'recommendation',
    body: { recommendation: {
      action: 'Shorten the form by one field.', reason: 'Half the people stop at the phone number.', affected_group: 'Solo owners',
      kept_the_same: ['the ad'], evidence: 'runs/numbers/week.json', made_at: '2026-12-22T14:30:00Z',
    } },
  });
  const scope = { companyId: t.companyId, locationId: 'location-a' };
  assert.ok(recordDecision(scope, { decision_id: `d-${id}`, run_id: id, experiment_id: 'exp-0', page_key: 'main', idea: 'B0', verdict: 'keep_a', reason: 'Version A had more sign-ups.', decided_at: '2026-12-20T10:00:00Z' }).ok);
  assert.ok(recordReportReceipt(scope, {
    report_id: `r-${id}`, revision: 1, run_id: id, period: { start: '2026-12-14T05:00:00Z', end: '2026-12-21T05:00:00Z' }, channel: 'email',
    recipient_ref: 'secret-recipient', delivery_key: `k-${id}`, provider_status: 'sent', text_file: 'runs/report.html',
    metrics: [{ name: 'visits', value: null, count: 700, denominator: null, currency: null, source: 'Convert & Flow', note: null }],
    missing_counts: ['visits to version B: not counted'], freshness: [], corrects_report_id: null,
  }).ok);
  return { id, pageCard, approval };
}

// ── A1: every state ─────────────────────────────────────────────────────────

test('F54-A1 loading, then empty: every panel says so and claims nothing', async () => {
  const id = await register(A);
  await onCampaign(A, id, (page) => {
    assert.match(page.firstText, /Loading your campaign/);
    assert.doesNotMatch(page.text(), /Loading/);
    for (const name of ['approvals', 'cards', 'recommendation', 'ads', 'routing', 'reports', 'activity', 'history']) {
      assert.match(page.panel(name), /None yet\./, `${name} says none yet`);
    }
    assert.match(page.panel('alerts'), /No open alerts\./);
    assert.match(page.panel('numbers'), /Time covered: Not known yet/);
    assert.match(page.text(), /Client: Name of company-a/);
    assert.match(page.text(), /Live address: Nothing is live yet/);
    assert.equal(page.box.querySelector('[data-testid="funnel-practice"]'), null);
  });
});

test('F54-A1 real: client, goal, ad, live address, period, freshness, three statuses, one recommendation, approvals, history', async () => {
  const { id, approval } = await fullRun(A);
  await onCampaign(A, id, (page) => {
    assert.equal(page.box.querySelector('h1')!.textContent, 'Book class');
    assert.match(page.text(), /Goal: Fill the spring book class/);
    assert.match(page.text(), /Live address: https:\/\/www\.example\.com\/class/);
    assert.match(page.panel('status'), /BuildingBuilt and checked.*AdsBeing reviewed.*TestRunning/);
    assert.match(page.panel('ads'), /Ad one.*Learn to write in six weeks\./);
    assert.match(page.panel('numbers'), /Time covered: Dec \d+, 2026.* to Dec \d+, 2026/);
    assert.match(page.panel('numbers'), /Convert and flow: Up to date/);
    assert.match(page.panel('recommendation'), /Shorten the form by one field\./);
    assert.match(page.panel('approvals'), /Put the solo page live.*Waiting on you/);
    assert.equal(page.box.querySelector('[data-testid="funnel-approvals"] a')!.getAttribute('href'), `/approvals/${approval}`);
    // Only a done step with its stored result is a change; the other steps are not.
    assert.match(page.panel('history'), /You confirmed the offer/);
    assert.match(page.panel('history'), /Test read: Keep version A\. Version A had more sign-ups\./);
    assert.doesNotMatch(page.panel('history'), /Ads are being checked/);
    assert.match(page.panel('reports'), /Sent\. We cannot tell if it was read\..*Missing: visits to version B/);
    // Nothing private and no internal id reaches the page.
    assert.doesNotMatch(page.box.innerHTML, /secret-recipient|binding-a|location-a|company-a-ws/);
    assert.equal(page.box.querySelector('[data-testid="funnel-practice"], [data-testid="funnel-stale"], [data-testid="funnel-late"]'), null);
  });
});

test('F54-A1 the three statuses follow a newer stored campaign record, never an older one', async () => {
  const id = await register(A, { revision: 2, build_state: 'waiting' });
  const campaign = (revision: number, over: Dict) => ({ event_type: 'run', body: { campaign: { revision, build_state: 'draft', ...over } } });
  await tell(A, id, campaign(1, { build_state: 'failed' }));
  await onCampaign(A, id, (page) => assert.match(page.panel('status'), /BuildingWaiting.*AdsNo ads yet.*TestNo test/));
  await tell(A, id, campaign(3, { build_state: 'verified', provider_delivery_state: 'live', experiment_state: 'planned' }));
  await onCampaign(A, id, (page) => assert.match(page.panel('status'), /BuildingBuilt and checked.*AdsRunning.*TestPlanned, not started/));
});

test('F54FU1-A4 of two stored run events that arrive out of order, the statuses follow the highest revision', async () => {
  const id = await register(A);
  const campaign = (revision: number, build: string, at: string) =>
    ({ event_type: 'run', occurred_at: at, body: { campaign: { revision, build_state: build, provider_delivery_state: 'absent', experiment_state: 'none' } } });
  await tell(A, id, campaign(3, 'verified', '2026-12-22T14:00:00Z'));
  await tell(A, id, campaign(2, 'failed', '2026-12-22T14:05:00Z'));
  await onCampaign(A, id, (page) => assert.match(page.panel('status'), /BuildingBuilt and checked/));
  await tell(A, id, campaign(4, 'waiting', '2026-12-22T13:00:00Z'));
  await onCampaign(A, id, (page) => assert.match(page.panel('status'), /BuildingWaiting/));
});

/** The words of each ad on the page, in order. */
const adsOf = (page: Page) => [...page.box.querySelectorAll('[data-testid="funnel-ads"] li')].map((e) => e.textContent!);

test('F54FU5-A1 of two stored cards of one ad that arrive out of order, the highest revision is shown, and the later one of the same revision', async () => {
  const id = await register(A);
  const ad = (revision: number, text: string, time: string, name = 'ad-set-1') =>
    card({ occurred_at: `2026-12-22T${time}:00Z`, record: { kind: 'ad_set', id: name, revision }, title: name, content: { text } });
  const shows = (...ads: RegExp[]) => onCampaign(A, id, (page) => {
    const seen = adsOf(page);
    assert.equal(seen.length, ads.length, seen.join(' | '));
    ads.forEach((words, i) => assert.match(seen[i], words));
  });
  await tell(A, id, ad(3, 'Three', '14:00'));
  await tell(A, id, ad(1, 'Other ad', '14:01', 'ad-set-2'));
  await tell(A, id, ad(2, 'Two, late', '14:05'));
  await shows(/Three/, /Other ad/);
  await tell(A, id, ad(3, 'Three again', '14:10'));
  await tell(A, id, ad(3, 'Three, late', '14:07'));
  await shows(/Three again/, /Other ad/);
  await tell(A, id, ad(4, 'Four', '13:00'));
  await shows(/Four/, /Other ad/);
});

test('F54FU5-A3 a card that names no revision is about the newest one told before it, as the engine sends the written, drafted and live ads', async () => {
  const id = await register(A);
  const ad = (time: string, text: string, revision?: number, state = 'draft') =>
    card({ occurred_at: `2026-12-22T${time}:00Z`, record: { kind: 'ad_set', id: 'ad-set-1', ...(revision ? { revision } : {}) }, content: { text }, state });
  const shows = (words: RegExp) => onCampaign(A, id, (page) => {
    assert.equal(adsOf(page).length, 1);
    assert.match(adsOf(page)[0], words);
  });
  await tell(A, id, ad('10:00', 'First ideas', 1));
  await tell(A, id, ad('11:00', 'First words'));
  await shows(/First words/);
  await tell(A, id, ad('12:00', 'New ideas', 2));
  await shows(/New ideas/);
  await tell(A, id, ad('13:00', 'New words', undefined, 'live'));
  await shows(/Live.*New words/);
  await tell(A, id, ad('13:30', 'Old ideas, late', 1));
  await tell(A, id, ad('11:30', 'Old words, late'));
  await shows(/Live.*New words/);
});

test('F54-A1 stale: old sources are named, and a failed re-read keeps the page but says it may be old', async () => {
  const id = await register(A, { goal: 'Fill the class' });
  await tell(A, id, {
    event_type: 'numbers',
    body: { period: { start: '2026-12-01T00:00:00Z', end: '2026-12-08T00:00:00Z' }, figures: [], freshness: [{ source: 'ad_account', last_good_at: null, state: 'stale' }] },
  });
  await onCampaign(A, id, async (page) => {
    assert.ok(page.box.querySelector('[data-testid="funnel-stale"]'));
    assert.match(page.panel('numbers'), /Ad account: Out of date/);
    assert.equal(page.box.querySelector('[data-testid="funnel-late"]'), null);
    wire.down = true;
    await page.comeBack();
    assert.ok(page.box.querySelector('[data-testid="funnel-late"]'));
    assert.match(page.text(), /Fill the class/);
  });
});

test('F54-A1 denied: a stranger sees only the sign-in words, and another client never sees the run', async () => {
  const id = await register(A, { goal: 'Only for client A' });
  await signIn(A);
  wire.headers.delete('cookie');
  const view = async () => {
    const React = await import('react');
    const { FunnelRunView } = await import('../../src/components/funnel-runs/FunnelRunView');
    return React.createElement(FunnelRunView, { runId: id });
  };
  await onPage(view, (page) => {
    assert.equal(page.box.querySelector('[data-testid="funnel-closed"]')!.getAttribute('data-why'), 'denied');
    assert.doesNotMatch(page.text(), /Only for client A/);
    assert.equal(wire.calls.length, 0, 'nothing else is even asked for');
  });
  await signIn(B);
  await onPage(view, (page) => {
    assert.equal(page.box.querySelector('[data-testid="funnel-closed"]')!.getAttribute('data-why'), 'not_found');
    assert.doesNotMatch(page.text(), /Only for client A/);
  });
});

test('F54-A1 simulated: a run stored as a test run says it is practice', async () => {
  const id = `run-${randomUUID()}`;
  await post(registerPOST, A, '/api/funnel-runs', {
    run_id: id, request_key: `key-${id}`, location_id: 'location-a', workspace_id: 'company-a-ws', payload: { environment: 'test', build_state: 'draft' },
  });
  await onCampaign(A, id, (page) => {
    assert.match(page.box.querySelector('[data-testid="funnel-practice"]')!.textContent!, /This is a practice run\./);
  });
});

test('F54: switching clients shuts an open page and a change made on it is never sent', async () => {
  const other = createClient({ name: 'Another client' });
  const id = await register(A, { goal: 'Goal of client A' });
  await onCampaign(A, id, async (page) => {
    assert.match(page.text(), /Goal of client A/);
    wire.headers.set('cookie', `${wire.headers.get('cookie')}; ${SELECTED_CLIENT_COOKIE}=${other.id}`);
    await page.press('Switch to');
    assert.equal(wire.calls.filter((c) => c.method === 'POST').length, 0, 'no write for the client that was left');
    assert.equal(page.box.querySelector('[data-testid="funnel-closed"]')!.getAttribute('data-why'), 'switched');
    assert.doesNotMatch(page.text(), /Goal of client A/);
  });
  await onCampaign(A, id, (page) => {
    assert.equal(page.box.querySelector('[data-testid="funnel-closed"]')!.getAttribute('data-why'), 'other_client');
  }, `; ${SELECTED_CLIENT_COOKIE}=${other.id}`);
});

// ── A2: no share without what it is a share of ──────────────────────────────

test('F54-A2 a number shows what it was counted from, and a missing one is never zero', async () => {
  const words = (over: Dict) => records.figureWords({ name: 'sign_ups', value: null, count: null, denominator: null, currency: null, ...over } as never);
  assert.equal(words({ count: 42, denominator: 700 }), '42 of 700 (6%)');
  assert.equal(words({ count: 0, denominator: 0 }), '0 of 0');
  assert.equal(words({ count: 42 }), '42 counted. The total is not known.');
  assert.equal(words({ value: 0.06 }), 'Not shown. We do not know the total behind it.');
  assert.equal(words({ value: 12.5, currency: 'USD', denominator: 42 }), '$12.50, worked out from 42');
  assert.equal(words({}), 'Not counted');
  assert.equal(words({ name: 'ad_spend' }), 'Spend unknown');

  const { id } = await fullRun(A);
  await onCampaign(A, id, (page) => {
    assert.match(page.panel('numbers'), /Registrations42 of 700 \(6%\)/);
    assert.match(page.panel('numbers'), /Cost per registrationSpend unknown/);
    assert.match(page.panel('reports'), /Visits700 counted\. The total is not known\./);
    for (const figure of page.box.querySelectorAll('[data-testid="funnel-figure"]')) {
      if (figure.textContent!.includes('%')) assert.match(figure.textContent!, /\d+ of \d+ \(/);
    }
    assert.equal(page.box.querySelectorAll('svg, canvas, meter, progress, [role="progressbar"]').length, 0, 'the page draws no chart');
  });
});

// ── A3: keyboard, larger text, plain words ──────────────────────────────────

test('F54-A3 keyboard order follows the page, every control has a name, and text grows with the reader’s setting', async () => {
  const { id } = await fullRun(A);
  await onCampaign(A, id, (page) => {
    const controls = [...page.box.querySelectorAll<HTMLElement>('a, button, [tabindex]')];
    assert.ok(controls.length > 8);
    for (const control of controls) {
      assert.ok(control.tabIndex === 0 && !control.hasAttribute('tabindex'), 'the order is the page order');
      assert.ok(control.textContent!.trim(), 'every control has words');
      assert.match(control.className, /focus-visible:outline/, `${control.textContent} shows where the keyboard is`);
      if (control.tagName === 'BUTTON') assert.equal(control.getAttribute('type'), 'button');
      else assert.ok(control.getAttribute('href'));
    }
    const levels = [...page.box.querySelectorAll('h1, h2, h3')].map((h) => Number(h.tagName[1]));
    assert.equal(levels.filter((l) => l === 1).length, 1);
    levels.reduce((before, level) => { assert.ok(level <= before + 1, 'no heading level is skipped'); return level; }, 0);
    for (const section of page.box.querySelectorAll('section')) {
      assert.ok(document.getElementById(section.getAttribute('aria-labelledby')!)?.textContent);
    }
    for (const img of page.box.querySelectorAll('img')) assert.ok(img.getAttribute('alt'));
  });
  for (const file of ['components/funnel-runs/FunnelRunView.tsx', 'app/funnel-runs/page.tsx']) {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    // Fixed-pixel sizes ignore the reader's text size: arbitrary px and this theme's own px names.
    assert.doesNotMatch(source, /text-\[|text-(display|kpi-value|page-title|section|card-title|sub-heading|body|body-lg|label|caption|badge)\b|text-xs/);
    assert.doesNotMatch(source, /overflow-hidden|truncate|line-clamp/, 'larger text is never cut off');
  }
});

/** The plain-message rules for a line that is not a whole message: length, banned words, codes, paths. */
function plain(line: string): string[] {
  return checkPlainMessage(line).problems.filter((p) => !/^must end|^ends without|^reading grade/.test(p));
}

test('F54-A3 the page’s own words are plain', async () => {
  const said = Object.values(records).flatMap((value) => (typeof value === 'string' ? [value]
    : value && typeof value === 'object' ? Object.values(value as Record<string, string | Record<string, string>>).flatMap((v) => (typeof v === 'string' ? [v] : Object.values(v)))
      : []));
  assert.ok(said.length > 60);
  for (const line of said) assert.deepEqual(plain(line), [], line);

  const id = await register(A);
  await onCampaign(A, id, (page) => {
    const lines = [...page.box.querySelectorAll('h1, h2, p, button, dt, dd')].map((e) => e.textContent!.trim()).filter(Boolean);
    for (const line of lines) assert.deepEqual(plain(line), [], line);
    const sentences = lines.filter((l) => /\.$/.test(l)).join(' ');
    assert.ok(readingGrade(sentences) <= 6, `reading grade ${readingGrade(sentences)}: ${sentences}`);
  });
});

// ── A4 and A7: routing, alerts, and the menu entry ──────────────────────────

test('F54-A4 routing shows the stored address, pages, rules, default, versions and test, and the newer record wins', async () => {
  const id = await register(A);
  await tell(A, id, { event_type: 'routing', body: { destination: destination(A, id), active_tests: [{ page_key: 'solo', experiment_id: 'exp-1' }] } });
  await onCampaign(A, id, (page) => {
    assert.match(page.panel('routing'), /Main address: https:\/\/www\.example\.com\/class/);
    const [main, solo, ...more] = [...page.box.querySelectorAll('[data-testid="funnel-page"]')].map((e) => e.textContent!);
    assert.equal(more.length, 0);
    assert.match(main, /Main \(everyone else goes here\)Live\. https:\/\/www\.example\.com\/class.*No rule\. It fits anyone\..*Version A, draft 1\. No second version yet.*Test: none/);
    assert.match(solo, /SoloDraft\. No address yet.*Shown for: Audience: solo\. Days: mon, tue.*Version A, draft 3\. Version B, draft 2.*Test: Running/);
  });
  const next = destination(A, id, { revision: 2 }) as { pages: Dict[] };
  next.pages[0].address = 'https://www.example.com/new';
  const saved = saveDestination({ companyId: A.companyId, locationId: 'location-a' }, next as never);
  assert.ok(saved.ok, JSON.stringify(saved));
  await onCampaign(A, id, (page) => assert.match(page.panel('routing'), /Main address: https:\/\/www\.example\.com\/new/));
});

test('F54FU1-A4 of two stored routing events that arrive out of order, the highest revision is shown, and the later one of the same revision', async () => {
  const id = await register(A);
  const routing = (revision: number, address: string, at: string, tests: Dict[] = []) => {
    const told = destination(A, id, { revision }) as { pages: Dict[] };
    told.pages[0].address = `https://www.example.com/${address}`;
    return { event_type: 'routing', occurred_at: at, body: { destination: told, active_tests: tests } };
  };
  await tell(A, id, routing(3, 'three', '2026-12-22T14:00:00Z'));
  await tell(A, id, routing(2, 'two', '2026-12-22T14:05:00Z'));
  await onCampaign(A, id, (page) => {
    assert.match(page.panel('routing'), /Main address: https:\/\/www\.example\.com\/three/);
    assert.doesNotMatch(page.panel('routing'), /Test: Running/);
  });
  // A test starts on the same pages: same revision, later event.
  await tell(A, id, routing(3, 'three', '2026-12-22T14:10:00Z', [{ page_key: 'solo', experiment_id: 'exp-1' }]));
  await onCampaign(A, id, (page) => assert.match(page.panel('routing'), /example\.com\/three.*Test: Running/));
  await tell(A, id, routing(4, 'four', '2026-12-22T13:00:00Z'));
  await onCampaign(A, id, (page) => assert.match(page.panel('routing'), /Main address: https:\/\/www\.example\.com\/four/));
});

test('F54-A4 alerts come from both stores, once each, newest state, never a recovered one', async () => {
  const id = await register(A);
  const scope = { companyId: A.companyId, locationId: 'location-a' };
  const key = `tracking:${id}`;
  assert.ok(recordAlert(scope, { alert_kind: 'tracking_stopped', run_id: id, state: 'open', repeat_key: key, first_seen_at: '2026-12-22T08:00:00Z', last_seen_at: '2026-12-22T08:00:00Z', line: 'No tracking for an hour.' }).ok);
  await tell(A, id, alertEvent());
  await tell(A, id, alertEvent({ state: 'acknowledged', last_seen_at: '2026-12-22T12:00:00Z' }));
  await tell(A, id, alertEvent({ alert_kind: 'page_error_spike', repeat_key: 'errors:main', page_key: null, line: 'The page did not load.' }));
  await tell(A, id, alertEvent({ alert_kind: 'page_error_spike', repeat_key: 'errors:main', page_key: null, state: 'recovered', last_seen_at: '2026-12-22T13:00:00Z', line: 'The page loads again.' }));
  await onCampaign(A, id, (page) => {
    const alerts = [...page.box.querySelectorAll('[data-testid="funnel-alert"]')].map((e) => e.textContent!);
    assert.equal(alerts.length, 2);
    assert.match(alerts[0], /Slow page \(Solo page\): Seen and being fixed.*Last seen: Dec 22, 2026/);
    assert.match(alerts[1], /Tracking stopped: Open.*No tracking for an hour\./);
  });
});

async function menus(): Promise<React.ReactElement> {
  const React = await import('react');
  const { PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { default: MobileNav } = await import('../../src/components/MobileNav');
  const { default: AppShell } = await import('../../src/components/AppShell');
  return React.createElement(PathnameContext.Provider, { value: '/' },
    React.createElement('div', { id: 'mobile' }, React.createElement(MobileNav)),
    React.createElement('div', { id: 'shell' }, React.createElement(AppShell, null, 'page')));
}
const entries = (page: Page, menu: string) => [...page.box.querySelectorAll(`#${menu} nav a`)].filter((a) => a.getAttribute('href') === FUNNEL_OPEN_PATH_PREFIX);

test('F54-A4 F54-A7 both menus show the entry only where a funnel run exists, with the label and address from funnel-surfaces', async () => {
  await register(A);
  await signIn(A);
  await onPage(menus, (page) => {
    assert.equal(entries(page, 'mobile').length, 1);
    assert.ok(entries(page, 'shell').length >= 1);
    for (const link of [...entries(page, 'mobile'), ...entries(page, 'shell')]) {
      assert.equal(link.textContent!.trim(), FUNNEL_MENU_LABEL);
    }
  });
  const hidden = (page: Page) => assert.equal(entries(page, 'mobile').length + entries(page, 'shell').length, 0);
  await signIn(EMPTY);
  await onPage(menus, hidden);
  await signIn(A);
  wire.headers.delete('cookie');
  await onPage(menus, hidden);
});

test('F54-A7 the rule is the one value in funnel-surfaces, and the menu files hold no rule, label or address', async () => {
  const { funnelEntryShows } = await import('../../src/components/funnel-runs/useFunnelEntry');
  assert.equal(funnelEntryShows(FUNNEL_MENU_SHOW_RULE, true), true);
  assert.equal(funnelEntryShows(FUNNEL_MENU_SHOW_RULE, false), false);
  assert.equal(funnelEntryShows('never', true), false, 'changing the value changes the menu');
  for (const file of ['AppShell.tsx', 'MobileNav.tsx', 'Header.tsx']) {
    const source = fs.readFileSync(path.join(SRC, 'components', file), 'utf8');
    for (const own of [FUNNEL_OPEN_PATH_PREFIX + "'", FUNNEL_MENU_LABEL, FUNNEL_MENU_SHOW_RULE, 'funnel-surfaces']) {
      assert.ok(!source.includes(own), `${file} must not hold ${own}`);
    }
    assert.ok(source.includes('useFunnelEntry()'));
  }
  // The feature's own files hold no copy of the label or the address either.
  for (const file of ['components/funnel-runs/FunnelRunView.tsx', 'components/funnel-runs/useFunnelEntry.ts', 'app/funnel-runs/page.tsx', 'app/funnel-runs/[id]/page.tsx', 'lib/attention.ts']) {
    const code = fs.readFileSync(path.join(SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!code.includes(FUNNEL_MENU_LABEL), `${file} reads the label`);
    assert.doesNotMatch(code, /['"`]\/funnel-runs/, `${file} reads the address`);
  }
});

test('F54-A5 the list page opens each of this client’s campaigns at the address from funnel-surfaces', async () => {
  const mine = await register(B, { offer_name: 'Offer of B' });
  await register(A, { offer_name: 'Offer of A' });
  const { default: FunnelRunsPage } = await import('../../src/app/funnel-runs/page');
  await signIn(B);
  await onPage(() => FunnelRunsPage(), (page) => {
    assert.equal(page.box.querySelector('h1')!.textContent, FUNNEL_MENU_LABEL);
    assert.match(page.text(), /Offer of B/);
    assert.doesNotMatch(page.text(), /Offer of A/);
    assert.ok([...page.box.querySelectorAll('a')].some((a) => a.getAttribute('href') === funnelOpenPath(mine) && /^Open/.test(a.textContent!)));
  });
  await signIn(EMPTY);
  await onPage(() => FunnelRunsPage(), (page) => assert.match(page.text(), /No campaigns yet\./));
  wire.headers.delete('cookie');
  await onPage(() => FunnelRunsPage(), (page) => assert.match(page.text(), /Please sign in/));
});

// ── A5: activity, pictures and the mode ─────────────────────────────────────

test('F54-A5 activity lists only stored steps and cards, newest first; Open shows the stored pictures and never the page', async () => {
  const { id, pageCard } = await fullRun(A);
  await tell(A, id, { event_type: 'mode', occurred_at: '2026-12-22T15:00:00Z', body: { working_mode: 'do_it_for_me' } });
  await tell(A, id, card({ card_kind: 'question', record: { kind: 'contact_record', id: 'visitor-1' }, title: 'A visitor record' }));
  const last = await tell(A, id, step({ occurred_at: '2026-12-22T16:00:00Z', line: 'Called back visitor@person.test on +1 555 010 0199' }));
  const stored = queryAll<{ event_id: string; payload_json: string }>(
    `SELECT event_id, payload_json FROM funnel_events WHERE run_id = ? AND event_type IN ('step', 'card') ORDER BY occurred_at DESC, seq DESC`, [id],
  ).filter((e) => !e.payload_json.includes('contact_record')).map((e) => e.event_id);
  await onCampaign(A, id, async (page) => {
    const rows = [...page.box.querySelectorAll('[data-testid="funnel-event"]')];
    assert.deepEqual(rows.map((r) => r.getAttribute('data-event')), stored);
    assert.equal(rows[0].getAttribute('data-event'), last);
    assert.match(rows[0].textContent!, /Called back \(hidden\) on \(hidden\)/);
    assert.doesNotMatch(page.text(), /A visitor record/);

    const row = rows.find((r) => r.getAttribute('data-event') === pageCard)!;
    assert.equal(row.querySelector('img'), null);
    assert.equal(row.querySelector('button')!.getAttribute('aria-expanded'), 'false');
    await page.press('Open', row);
    assert.equal(row.querySelector('button')!.getAttribute('aria-expanded'), 'true');
    const pictures = [...row.querySelectorAll('img')];
    assert.equal(pictures.length, 1);
    const src = new URL(pictures[0].getAttribute('src')!, `http://${A.host}`);
    assert.equal(src.pathname, '/api/files/preview');
    const file = await previewGET(new NextRequest(src));
    assert.equal(file.status, 200, 'the preview route serves this very address');
    assert.equal(file.headers.get('content-type'), 'image/png');
    assert.equal(page.box.querySelectorAll('iframe, object, embed, script').length, 0);
    assert.ok(!page.box.innerHTML.includes('solo.html'), 'the page’s HTML is never named or loaded');
  });
});

test('F54-A5 the mode switch sends one command, says working on it while it waits, then shows the stored mode', async () => {
  const id = await register(A);
  await onCampaign(A, id, async (page) => {
    const mode = () => page.box.querySelector('[data-testid="funnel-mode-name"]')!.textContent;
    const posts = () => wire.calls.filter((c) => c.method === 'POST');
    assert.equal(mode(), 'Do it for me');
    const button = [...page.box.querySelectorAll('button')].find((b) => b.textContent!.includes('Let me drive'))!;
    await page.act(() => { button.click(); });
    await page.act(() => { button.click(); });
    assert.equal(posts().length, 1, 'a second press sends nothing');
    assert.equal(posts()[0].path, `/api/funnel-runs/${id}/actions`);
    assert.equal(posts()[0].body!.action, 'campaign.set_mode');
    assert.deepEqual(posts()[0].body!.inputs, { working_mode: 'drive_it_myself' });
    assert.match(page.panel('mode'), /Working on it/);
    assert.equal(mode(), 'Do it for me', 'the page never guesses the answer');
    assert.equal(button.getAttribute('aria-disabled'), 'true');

    const queued = queryAll<{ id: string }>(`SELECT id FROM events WHERE type = 'funnel_command' AND json_extract(metadata, '$.run_id') = ?`, [id]);
    assert.equal(queued.length, 1);
    await tell(A, id, { event_type: 'mode', body: { working_mode: 'drive_it_myself' } });
    await tell(A, id, step({ step: 'command.run', state: 'done', line: 'You drive now', command_id: queued[0].id, command_outcome: 'done' }));
    await page.comeBack();
    assert.equal(mode(), 'Let me drive');
    assert.doesNotMatch(page.panel('mode'), /Working on it/);
  });
});

test('F54FU5-A2 an older mode event that arrives late does not change the mode on the page', async () => {
  const id = await register(A);
  const mode = (working_mode: string, time: string) => ({ event_type: 'mode', occurred_at: `2026-12-22T${time}:00Z`, body: { working_mode } });
  await tell(A, id, mode('drive_it_myself', '14:00'));
  await tell(A, id, mode('do_it_for_me', '13:00'));
  await onCampaign(A, id, (page) => assert.equal(page.box.querySelector('[data-testid="funnel-mode-name"]')!.textContent, 'Let me drive'));
});

test('F54-A5 a change that did not arrive is sent again under the same key, and a refused one says so', async () => {
  const id = await register(A);
  await onCampaign(A, id, async (page) => {
    const posts = () => wire.calls.filter((c) => c.method === 'POST');
    wire.down = true;
    await page.press('Switch to');
    assert.match(page.panel('mode'), /That did not go through\. Please try again\./);
    wire.down = false;
    await page.press('Switch to');
    assert.equal(posts().length, 2);
    assert.equal(posts()[0].body!.request_key, posts()[1].body!.request_key);
    const [queued, ...more] = queryAll<{ id: string }>(`SELECT id FROM events WHERE type = 'funnel_command' AND json_extract(metadata, '$.run_id') = ?`, [id]);
    assert.equal(more.length, 0);
    await tell(A, id, step({ step: 'command.run', state: 'failed', line: 'A page is going live right now.', command_id: queued.id, command_outcome: 'refused' }));
    await page.comeBack();
    assert.match(page.panel('mode'), /Do it for me.*That change was not made\. A page is going live right now\./);
  });
});

// ── A6: cards, lanes and "waiting on you" ───────────────────────────────────

const waitingOn = (t: Tenant) => listAttention({ tenantId: t.tenantId, companyId: t.companyId, sharedHost: false }).items;

test('F54-A6 the stages show the board’s own lane words and reasons, and the page moves no card', async () => {
  const { id } = await fullRun(A);
  const cards = () => queryAll<Dict>('SELECT * FROM tasks ORDER BY id');
  const before = cards();
  await onCampaign(A, id, async (page) => {
    const seen = Object.fromEntries([...page.box.querySelectorAll('[data-testid="funnel-card"]')].map((e) => [e.getAttribute('data-stage'), e.textContent!]));
    assert.deepEqual(Object.keys(seen), ['main', 'plan', 'ads', 'pages']);
    for (const stored of before.filter((c) => c.campaign_id === `ufa-${id}`)) {
      assert.ok(seen[String(stored.stage_slug)].includes(STATUS_PILL_LABELS[String(stored.status)]), `${stored.stage_slug} shows its lane`);
    }
    assert.match(seen.plan, /In Progress.*You confirmed the offer/);
    assert.match(seen.ads, /Review \/ QC.*Ads are being checked/);
    assert.match(seen.pages, /Blocked.*we need something from you: Say yes to the solo page/);
    assert.ok([...new Set(wire.calls.map((c) => c.path))].every((p) => p.startsWith(`/api/funnel-runs/${id}`)));
    assert.ok(wire.calls.every((c) => c.method === 'GET'));
    await page.comeBack();
  });
  assert.deepEqual(cards(), before);
});

test('F54-A6 a card that waits on an approval is in "waiting on you" once, also after the answer', async () => {
  const id = await register(B);
  const approval = askApproval(B, `approval-${id}`);
  await tell(B, id, step({ stage: 'pages', stage_state: 'waiting_on_owner', state: 'waiting', step: 'page.approve', line: 'Say yes to the page', approval_id: approval }));
  const blocked = queryAll<{ stage_slug: string }>(`SELECT stage_slug FROM tasks WHERE campaign_id = ? AND status = 'blocked' AND block_audience = 'OWNER'`, [`ufa-${id}`]);
  assert.equal(blocked.length, 2, 'the board blocks the stage card and the main card');
  assert.deepEqual(waitingOn(B).map((r) => r.key), [`approval:${approval}`]);
  assert.equal(countAttention({ tenantId: B.tenantId, companyId: B.companyId, sharedHost: false }), 1);

  run(`UPDATE approval_requests SET status = 'approved' WHERE request_id = ?`, [approval]);
  assert.deepEqual(waitingOn(B), [], 'an answered approval waits on nobody while the engine catches up');
  run(`UPDATE approval_requests SET status = 'pending', expires_at = '2020-01-01T00:00:00.000Z' WHERE request_id = ?`, [approval]);
  assert.deepEqual(waitingOn(B).map((r) => r.key), [`blocked:ufa-${id}:pages`], 'an approval that ran out of time leaves the card on the list');
  await tell(B, id, step({ occurred_at: '2026-12-22T15:00:00Z', stage: 'pages', stage_state: 'working', line: 'Going on' }));
  assert.deepEqual(waitingOn(B), []);
});

test('F54-A6 a card that waits on the owner without an approval is listed once, in plain words, for its own client only', async () => {
  const id = await register(B);
  await tell(B, id, step({ stage: 'plan', stage_state: 'waiting_on_owner', state: 'waiting', step: 'offer.confirm', line: 'Tell us the price' }));
  const rows = waitingOn(B);
  assert.deepEqual(rows.map((r) => r.key), [`blocked:ufa-${id}:plan`]);
  assert.equal(rows[0].link, funnelOpenPath(id));
  assert.equal(rows[0].plain_ok, true, rows[0].plain_problems.join('; '));
  assert.ok(!waitingOn(EMPTY).some((r) => r.key.includes(id)));
  await tell(B, id, step({ occurred_at: '2026-12-22T15:00:00Z', stage: 'plan', stage_state: 'working', line: 'Going on' }));
});

test('F54 an open alert that needs the owner joins "waiting on you" once, for its own client, until it is over', async () => {
  const id = await register(B);
  const lost = (over: Dict = {}) => alertEvent({ alert_kind: 'ad_account_disconnected', page_key: null, repeat_key: 'ads:lost', line: 'The ad account said no twice.', ...over });
  await tell(B, id, alertEvent());
  assert.deepEqual(waitingOn(B), [], 'the engine works on a slow page by itself');
  await tell(B, id, lost());
  await tell(B, id, lost({ last_seen_at: '2026-12-22T12:00:00Z' }));
  const rows = waitingOn(B);
  assert.deepEqual(rows.map((r) => r.key), [`campaign:alert:${id}:ads:lost`]);
  assert.equal(rows[0].link, funnelOpenPath(id));
  assert.equal(rows[0].plain_ok, true, rows[0].plain_problems.join('; '));
  assert.deepEqual(waitingOn(EMPTY), []);
  await tell(B, id, lost({ state: 'recovered', last_seen_at: '2026-12-22T13:00:00Z' }));
  assert.deepEqual(waitingOn(B), []);
});

test('F54 an approval that was taken back says so', async () => {
  const id = await register(A);
  const approval = askApproval(A, `approval-${id}`, 'approved');
  assert.ok(recordFunnelApproval({ companyId: A.companyId, locationId: 'location-a' }, {
    approval_id: approval, run_id: id, client_id: A.companyId, location_id: 'location-a', status: 'revoked', request: { kind: 'publish' },
    decided_by: { kind: 'owner', id: 'hidden-owner-id' }, decided_at: '2026-12-22T10:00:00Z', decided_in: 'chat',
  }).ok);
  await onCampaign(A, id, (page) => {
    assert.match(page.panel('approvals'), /Put the solo page live.*You took it back/);
    assert.doesNotMatch(page.box.innerHTML, /hidden-owner-id/);
  });
});

test('F54 the terminology page tells a funnel run from a board campaign', () => {
  const lines = fs.readFileSync(path.join(SRC, '..', 'docs', 'TERMINOLOGY.md'), 'utf8').split('\n').filter((l) => l.includes('**funnel run**'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /is not a board \*\*campaign\*\*/);
});

test('F54FU1-A5 the responsive audit opens a stored campaign, and invents none when there is no database', async () => {
  await register(A);
  const [first] = queryAll<{ run_id: string }>('SELECT run_id FROM funnel_runs ORDER BY rowid LIMIT 1');
  // F118: the open path is the static /funnel-studio frame page; its campaign view is still /funnel-runs/[id].
  const route = (dbPaths: string[]) => resolveRouteFixture('/funnel-runs/[id]', { dbPaths });
  assert.equal(route([process.env.DATABASE_PATH!]).href, `/funnel-runs/${first.run_id}`);
  assert.equal(route([]).unresolved, true);
  assert.match(String(route([]).reason), /no live "funnel_runs" row found/);
});
