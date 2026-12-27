import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {fileURLToPath} from 'node:url';

const page = process.env.A4TILE_PAGE ||
  fileURLToPath(new URL('../src/app/ad-to-text/page.tsx', import.meta.url));
const source = fs.readFileSync(page, 'utf8');
const start = source.indexOf('async function openSession()');
const end = source.indexOf('export default function AdToTextPage');
assert.ok(start >= 0 && end > start, 'openSession function present');
const snippet = stripTypeScriptTypes(source.slice(start, end), {mode: 'strip'});

const DEVICE_BOUND = 'Open this on your linked device or use the dashboard.';

class StubApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

function loadOpenSession({url, exchange, session, state = null}: {url: string, exchange: unknown, session?: unknown, state?: Record<string,unknown> | null}) {
  const calls: Array<{kind: 'exchange', path: string, body: Record<string,string>} | {kind: 'session', id?: string}> = [];
  const historyStates: {next: Record<string,unknown> | null, target: string}[] = [];
  const route = new URL(url);
  const history = {
    state,
    replaceState(next: Record<string,unknown> | null, _title: string, target: string | URL) {
      historyStates.push({next, target: String(target)});
      this.state = next;
      const u = new URL(String(target), route.origin);
      route.href = u.href;
    },
  };
  const window = {location: {href: url}, history};
  const sessionStorage = {
    store: new Map([['ats.installation', 'inst-1'], ['ats.workspace', 'tab-1']]),
    getItem(key: string) { return this.store.get(key) ?? null; },
    setItem(key: string, value: string) { this.store.set(key, value); },
  };
  const crypto = {randomUUID: () => 'exchange-uuid'};
  const deviceKey = (installationId: string) => 'device-new-' + installationId;
  const request = async (path: string, init: {body: string}) => {
    calls.push({kind: 'exchange', path, body: JSON.parse(init.body)});
    if (exchange instanceof Error) throw exchange;
    return exchange;
  };
  const getSession = async (id?: string) => {
    calls.push({kind: 'session', id});
    if (session instanceof Error) throw session;
    return session ?? {draft: {id: id || 'draft-new'}};
  };
  const fn = new Function(
    'sessionStorage', 'window', 'history', 'crypto', 'deviceKey', 'request', 'getSession', 'ApiError', 'URL', 'URLSearchParams',
    'return (' + snippet + ');',
  )(sessionStorage, window, history, crypto, deviceKey, request, getSession, StubApiError, URL, URLSearchParams);
  return {fn, calls, history, historyStates, route: () => new URL(historyStates.at(-1)?.target ?? url, new URL(url).origin)};
}

test('second device with its own dashboard session reopens the same campaign when the paired-device ticket is refused with the device-bound 410', async () => {
  const rejected = new StubApiError(DEVICE_BOUND, 410);
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text?campaignId=camp-1#ticket=t1',
    exchange: rejected,
    session: {draft: {id: 'camp-1', answers: {}}},
    state: {atsReceipt: 'stale-receipt', kept: true},
  });
  const out = await h.fn();
  assert.equal(out.draft.id, 'camp-1');
  assert.deepEqual(h.calls.map(c => c.kind), ['exchange', 'session']);
  assert.ok(h.calls[0].kind === 'exchange');
  assert.equal(h.calls[0].body.ticket, 't1');
  assert.equal(h.calls[0].body.device, 'device-new-inst-1');
  assert.ok(h.calls[1].kind === 'session');
  assert.equal(h.calls[1].id, 'camp-1');
  assert.ok(h.history.state);
  assert.equal(h.history.state.atsReceipt, undefined);
  assert.equal(h.history.state.atsExchange, undefined);
  assert.equal(h.history.state.kept, true);
  assert.equal(h.route().hash, '');
  assert.equal(h.route().searchParams.get('campaignId'), 'camp-1');
});

test('a matching ticket still exchanges normally and records its receipt', async () => {
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text?campaignId=camp-1#ticket=t1',
    exchange: {campaignId: 'camp-1', receipt: 'receipt-1'},
    session: {draft: {id: 'camp-1'}},
  });
  await h.fn();
  assert.ok(h.history.state);
  assert.equal(h.history.state.atsReceipt, 'receipt-1');
  assert.equal(h.route().hash, '');
  assert.equal(h.route().searchParams.get('campaignId'), 'camp-1');
  assert.ok(h.calls[1].kind === 'session');
  assert.equal(h.calls[1].id, 'camp-1');
});

test('an already-used ticket 410 stays an explicit failure', async () => {
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text?campaignId=camp-1#ticket=t1',
    exchange: new StubApiError('This link was already used.', 410),
    session: {draft: {id: 'camp-1'}},
  });
  await assert.rejects(() => h.fn(), /This link was already used/);
  assert.deepEqual(h.calls.map(c => c.kind), ['exchange']);
});

test('an unavailable or expired ticket 410 stays an explicit failure', async () => {
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text?campaignId=camp-1#ticket=t1',
    exchange: new StubApiError('That launch link is unavailable or has expired.', 410),
    session: {draft: {id: 'camp-1'}},
  });
  await assert.rejects(() => h.fn(), /unavailable or has expired/);
  assert.deepEqual(h.calls.map(c => c.kind), ['exchange']);
});

test('a device-bound 410 without a known campaign never guesses through the session fallback', async () => {
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text#ticket=t1',
    exchange: new StubApiError(DEVICE_BOUND, 410),
    session: {draft: {id: 'camp-1'}},
  });
  await assert.rejects(() => h.fn(), /linked device or use the dashboard/);
  assert.deepEqual(h.calls.map(c => c.kind), ['exchange']);
});

test('fallback still requires the authenticated dashboard session and surfaces its 401', async () => {
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text?campaignId=camp-1#ticket=t1',
    exchange: new StubApiError(DEVICE_BOUND, 410),
    session: new StubApiError('Your session has expired. Reload the page and sign in again.', 401),
  });
  await assert.rejects(() => h.fn(), /session has expired/);
  assert.deepEqual(h.calls.map(c => c.kind), ['exchange', 'session']);
  assert.ok(h.calls[1].kind === 'session');
  assert.equal(h.calls[1].id, 'camp-1');
});

test('non-410 exchange failures are still surfaced instead of silently bypassing the ticket', async () => {
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text#ticket=t1',
    exchange: new StubApiError('Connection interrupted. Check your connection and try again.', 0),
    session: {draft: {id: 'camp-1'}},
  });
  await assert.rejects(() => h.fn(), /Connection interrupted/);
  assert.deepEqual(h.calls.map(c => c.kind), ['exchange']);
});

test('tile/mobile launch without a ticket opens the owner workspace selection directly', async () => {
  const h = loadOpenSession({
    url: 'https://central.example/ad-to-text',
    exchange: new StubApiError('should not exchange', 500),
    session: {draft: {id: 'draft-latest'}},
  });
  const out = await h.fn();
  assert.equal(out.draft.id, 'draft-latest');
  assert.deepEqual(h.calls, [{kind: 'session', id: undefined}]);
  assert.equal(h.route().searchParams.get('campaignId'), 'draft-latest');
});
