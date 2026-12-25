/**
 * CCLINK: the owner brings the Convert & Flow sign-in from this box to Funnel Studio.
 * Real route, real signing, an isolated database and home folder; the app is a
 * stand-in fetch that checks the pass and the signed request the way it does.
 */
import './_isolated-db';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { JSDOM } from 'jsdom';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { getDb, getDbPath } from '../../src/lib/db';
import { canonicalJson, funnelStudioPrivateKeyPath, pairFunnelStudio } from '../../src/lib/funnel-studio-pair';
import { GET, POST } from '../../src/app/api/funnel-studio/link/route';

const HOST = 'cc.cclink.test';
const BOX = `https://${HOST}`;
const APP = 'https://app.cclink.test/base';
const OWNER = 'owner_cclink';
const SESSION = 'planted-app-session-token-0000';
const VALUES = {
  location_id: 'planted-location-id-0001',
  private_token: 'planted-private-token-0002',
  signin_token: 'planted-signin-token-0003',
};
const SECRETS = [...Object.values(VALUES), SESSION];

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  [HOST]: { tenantId: 'tenant-cclink', companyId: 'default', kind: 'self', installationId: 'install-cclink', subjects: [OWNER] },
});
process.env.MC_TENANT_SESSION_SECRET = 'cclink-test-session-secret';
process.env.MC_API_TOKEN = 'cclink-test-operator-token';
process.env.CC_PUBLIC_URL = BOX;
process.env.FUNNEL_STUDIO_APP_URL = APP;
process.env.OPENCLAW_PLATFORM = 'mac';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cclink-home-'));
process.env.HOME = home;
const store = path.join(home, '.openclaw', 'secrets', '.env');
const realFetch = globalThis.fetch;
const realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
let printed = '';

type Call = { url: string; body: Record<string, any>; session: string | null };
let calls: Call[] = [];
let registeredKey = '';

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function signedByRegisteredBox(signed: Record<string, unknown>): boolean {
  const { signature, ...unsigned } = signed;
  if (typeof signature !== 'string') return false;
  return cryptoVerify(null, Buffer.from(canonicalJson(unsigned)), createPublicKey(registeredKey), Buffer.from(signature, 'base64url'));
}

function appAnswers(call: Call): Response {
  if (call.url === `${APP}/api/pair`) {
    registeredKey = call.body.public_key;
    return json({ ok: true, box: { box_id: 'box_cclink', company_id: 'company_cclink' } }, 201);
  }
  if (call.url === `${APP}/api/session`) {
    if (call.body.origin !== BOX || !signedByRegisteredBox(call.body.pass)) return json({ ok: false, refusal: 'pass_wrong_signature' }, 401);
    return json({ ok: true, session: { token: SESSION } }, 200);
  }
  if (call.url === `${APP}/api/caf-link`) {
    if (call.session !== SESSION) return json({ ok: false, refusal: 'no_session' }, 401);
    if (!signedByRegisteredBox(call.body.request)) return json({ ok: false, refusal: 'link_bad_signature' }, 401);
    return json({ ok: true, link: { state: 'linked' } }, 201);
  }
  throw new Error(`unexpected call to ${call.url}`);
}

function stubApp(answers: (call: Call) => Response = appAnswers): void {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), body: JSON.parse(String(init?.body)), session: new Headers(init?.headers).get('x-ufa-session') };
    calls.push(call);
    return answers(call);
  }) as typeof fetch;
}

async function request(method: 'GET' | 'POST', options: { subject?: string; bearer?: boolean; body?: unknown } = {}) {
  const headers: Record<string, string> = { host: HOST, 'content-type': 'application/json' };
  if (options.bearer) headers.authorization = `Bearer ${process.env.MC_API_TOKEN}`;
  if (options.subject) {
    headers.cookie = `mc_tenant_session=${await signTenantGrant({
      purpose: 'session', tenantId: 'tenant-cclink', companyId: 'default', subject: options.subject, host: HOST,
      installationId: 'install-cclink', exp: Math.floor(Date.now() / 1000) + 3600, nonce: `n-${Math.random()}`,
    })}`;
  }
  const req = new Request(`http://${HOST}/api/funnel-studio/link`, {
    method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const res = await (method === 'GET' ? GET : POST)(req as never);
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as Record<string, unknown> };
}
const say = (subject = OWNER) => request('POST', { subject, body: { owner_approved: true } });

function writeStore(values: Partial<typeof VALUES>, file = store): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const names = { location_id: 'GOHIGHLEVEL_LOCATION_ID', private_token: 'GOHIGHLEVEL_API_KEY', signin_token: 'GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN' };
  fs.writeFileSync(file, Object.entries(values).map(([key, value]) => `export ${names[key as keyof typeof names]}="${value}"\n`).join(''), { mode: 0o600 });
}

function holdsNoSecret(text: string, where: string): void {
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `${where} holds no value`);
}

beforeEach(async () => {
  for (const name of Object.keys(process.env)) if (/^(GOHIGHLEVEL|GHL|CAF)_|^P(RIVATE_INTEGRATION|IT)_TOKEN$/.test(name)) delete process.env[name];
  fs.rmSync(path.join(home, '.openclaw'), { recursive: true, force: true });
  fs.rmSync(path.join(home, 'clawd'), { recursive: true, force: true });
  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  writeStore(VALUES);
  stubApp();
  await pairFunnelStudio({ code: 'one-time-code-1234567890' });
  calls = [];
  printed = '';
  for (const name of Object.keys(realConsole) as (keyof typeof realConsole)[]) {
    console[name] = (...args: unknown[]) => { printed += `${inspect(args, { depth: null })}\n`; };
  }
});

after(() => {
  Object.assign(console, realConsole);
  globalThis.fetch = realFetch;
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('CCLINK: the log guard sees a value inside a logged object, however deep', () => {
  for (const name of Object.keys(realConsole) as (keyof typeof realConsole)[]) {
    printed = '';
    console[name]('sending', { a: { b: { c: { values: VALUES } } } });
    assert.throws(() => holdsNoSecret(printed, 'the log'), /the log holds no value/, `console.${name}`);
  }
});

test('CCLINK: the owner sees names only, says yes, and the app gets the three values once, signed', async () => {
  const names = await request('GET', { subject: OWNER });
  assert.equal(names.status, 200);
  assert.deepEqual(names.json, {
    values: [{ name: 'Location id', found: true }, { name: 'Private token', found: true }, { name: 'Sign-in token', found: true }],
    ready: true,
  });
  assert.equal(calls.length, 0, 'looking sends nothing');

  const sent = await say();
  assert.equal(sent.status, 201);
  assert.deepEqual(sent.json, { linked: true, nothing_to_move: false }, 'no engine on this box, so nothing is said about campaigns');
  assert.deepEqual(calls.map((call) => call.url), [`${APP}/api/session`, `${APP}/api/caf-link`]);
  assert.equal(calls[0].body.pass.owner_id, OWNER);
  const { action, owner_approved: approved, request: signed, ...rest } = calls[1].body;
  assert.deepEqual([action, approved, rest], ['link_from_box', true, {}]);
  assert.deepEqual(Object.keys(signed).sort(), ['box_id', 'company_id', 'issued_at', 'request_key', 'signature', 'values']);
  assert.deepEqual(signed.values, VALUES);
  assert.deepEqual([signed.box_id, signed.company_id], ['box_cclink', 'company_cclink']);
  assert.match(signed.issued_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

  holdsNoSecret(names.text + sent.text, 'the answer');
  holdsNoSecret(printed, 'the log');
  holdsNoSecret(JSON.stringify(process.env), 'process.env');
  for (const file of [getDbPath(), `${getDbPath()}-wal`]) {
    if (fs.existsSync(file)) holdsNoSecret(fs.readFileSync(file, 'latin1'), 'the database');
  }
});

test('CCLINK: nobody but the registered owner, and nothing without the owner\'s yes', async () => {
  for (const method of ['GET', 'POST'] as const) {
    const body = method === 'POST' ? { owner_approved: true } : undefined;
    assert.equal((await request(method, { body })).status, 403);
    assert.equal((await request(method, { body, bearer: true })).status, 403);
    assert.equal((await request(method, { body, subject: 'not_the_owner' })).status, 403);
  }
  for (const body of [undefined, null, {}, { owner_approved: 'true' }, { owner_approved: false }]) {
    const res = await request('POST', { subject: OWNER, body });
    assert.deepEqual([res.status, res.json.error], [400, 'owner_yes_needed']);
  }
  assert.equal(calls.length, 0, 'the app was never called');

  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  assert.equal((await request('GET', { subject: OWNER })).json.error, 'not_connected');
  assert.equal((await say()).json.error, 'not_connected');
  assert.equal(calls.length, 0);
});

test('CCLINK: an app refusal or an unreachable app is a plain line and never carries a value back', async () => {
  // Another box's key is registered at the app for this box id: it refuses the signature.
  registeredKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const otherBox = await say();
  assert.deepEqual([otherBox.status, otherBox.json.error], [401, 'pass_wrong_signature']);
  assert.equal(calls.length, 1, 'the values are not sent after a refused sign-in');

  stubApp((call) => call.url.endsWith('/api/session')
    ? json({ ok: true, session: { token: SESSION } }, 200)
    : json({ ok: false, refusal: 'link_bad_signature' }, 401));
  assert.equal((await say()).json.error, 'link_bad_signature');

  stubApp((call) => call.url.endsWith('/api/session')
    ? json({ ok: true, session: { token: SESSION } }, 200)
    : json({ ok: false, refusal: 'caf_account_taken' }, 409));
  assert.match(String((await say()).json.message), /linked to another company/, 'the owner reads why, not a code');

  stubApp((call) => call.url.endsWith('/api/session')
    ? json({ ok: true, session: { token: SESSION } }, 200)
    : json({ ok: false, refusal: VALUES.private_token, message: JSON.stringify(call.body) }, 500));
  const echo = await say();
  assert.deepEqual([echo.status, echo.json.error], [502, 'link_failed']);
  holdsNoSecret(echo.text, 'the answer');

  stubApp(() => { throw new TypeError(`fetch failed ${VALUES.private_token}`); });
  const down = await say();
  assert.deepEqual([down.status, down.json.error], [503, 'app_unreachable']);
  holdsNoSecret(down.text + printed, 'the answer and the log');
});

test('CCLINK: values are found where Skill 6 finds them; a missing or placeholder value stops the send', async () => {
  writeStore({ location_id: VALUES.location_id, private_token: 'pit-abc123', signin_token: 'your-token-here' });
  const missing = await request('GET', { subject: OWNER });
  assert.deepEqual((missing.json.values as { found: boolean }[]).map((value) => value.found), [true, false, false]);
  assert.equal(missing.json.ready, false);
  assert.equal((await say()).json.error, 'values_missing');
  assert.equal(calls.length, 0);

  // A placeholder in the live environment does not hide the real one in a later store.
  process.env.GOHIGHLEVEL_API_KEY = 'pit-abc123';
  writeStore({ private_token: VALUES.private_token }, path.join(home, 'clawd', 'secrets', '.env'));
  process.env.GHL_FIREBASE_REFRESH_TOKEN = VALUES.signin_token;
  assert.equal((await say()).status, 201);
  assert.deepEqual(calls[1].body.request.values, VALUES);

  // A named secret file wins, unless other accounts could read it.
  const file = path.join(home, 'location');
  fs.writeFileSync(file, 'planted-location-from-file\n', { mode: 0o600 });
  process.env.GHL_LOCATION_ID_FILE = file;
  calls = [];
  assert.equal((await say()).status, 201);
  assert.equal(calls[1].body.request.values.location_id, 'planted-location-from-file');
  fs.chmodSync(file, 0o644);
  assert.equal((await say()).json.error, 'values_missing');
});

test('CCLINK: a box with no page builder sign-in links with the account id and key alone', async () => {
  const { signin_token: _none, ...account } = VALUES;
  writeStore({ ...account, signin_token: 'your-token-here' });
  const names = await request('GET', { subject: OWNER });
  assert.deepEqual((names.json.values as { found: boolean }[]).map((value) => value.found), [true, true, false]);
  assert.equal(names.json.ready, true);
  assert.equal((await say()).status, 201);
  assert.deepEqual(calls[1].body.request.values, account);
});

test('CCLINK: the panel shows names, sends only on the yes, and is mounted in Settings', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: `${BOX}/settings` });
  Object.assign(globalThis, { window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { default: FunnelStudioConnect } = await import('../../src/components/settings/FunnelStudioConnect');
  const seen: { method: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    assert.equal(url, '/api/funnel-studio/link');
    seen.push({ method: init?.method ?? 'GET', body: init?.body });
    return init?.method === 'POST'
      ? json({ linked: true }, 201)
      : json({ values: [{ name: 'Location id', found: true }, { name: 'Private token', found: true }, { name: 'Sign-in token', found: false }], ready: true }, 200);
  }) as typeof fetch;
  const box = dom.window.document.body.appendChild(dom.window.document.createElement('div'));
  const root = createRoot(box);
  const press = (label: string) => React.act(async () => {
    const button = [...box.querySelectorAll('button')].find((b) => b.textContent === label);
    assert.ok(button, `button ${label}`);
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });

  await React.act(async () => { root.render(React.createElement(FunnelStudioConnect, { initialStatus: { connected: true } })); });
  await press('Bring my Convert & Flow sign-in from this box');
  assert.match(box.textContent ?? '', /will ask you to sign in.*Location id.*Private token.*Sign-in token \(not on this box\)/);
  await press('Cancel');
  assert.deepEqual(seen.map((call) => call.method), ['GET'], 'Cancel sends nothing');
  await press('Bring my Convert & Flow sign-in from this box');
  await press('Yes, send them');
  assert.deepEqual(seen.at(-1), { method: 'POST', body: '{"owner_approved":true}' });
  assert.match(box.textContent ?? '', /Convert & Flow is linked in Funnel Studio/);
  await React.act(async () => { root.unmount(); });

  const settings = fs.readFileSync(path.resolve(__dirname, '../../src/app/settings/page.tsx'), 'utf8');
  assert.match(settings, /<FunnelStudioConnect \/>/);
});
