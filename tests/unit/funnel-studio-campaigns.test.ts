/**
 * The owner moves this box's campaigns into Funnel Studio with a press; nobody types the engine's command.
 * Real route and database; the box's engine is a stand-in Python module that keeps what it was asked.
 */
import './_isolated-db';
import test, { after, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { JSDOM } from 'jsdom';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { getDb } from '../../src/lib/db';
import { funnelStudioPrivateKeyPath, pairFunnelStudio } from '../../src/lib/funnel-studio-pair';
import { GET, POST } from '../../src/app/api/funnel-studio/link/route';

const HOST = 'cc.movebutton.test';
const OWNER = 'owner_movebutton';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'movebutton-home-'));
Object.assign(process.env, {
  MC_TENANT_REGISTRY_JSON: JSON.stringify({
    [HOST]: { tenantId: 'tenant-movebutton', companyId: 'box-company', kind: 'self', installationId: 'install-movebutton', subjects: [OWNER] },
  }),
  MC_TENANT_SESSION_SECRET: 'movebutton-test-session-secret',
  MC_API_TOKEN: 'movebutton-test-box-token',
  CC_PUBLIC_URL: `https://${HOST}`,
  FUNNEL_STUDIO_APP_URL: 'https://app.movebutton.test',
  OPENCLAW_ROOT: home,
  CC_PORT: '4321',
  GOHIGHLEVEL_LOCATION_ID: 'planted-location-id-0001',
  GOHIGHLEVEL_API_KEY: 'planted-private-token-0002',
});

const skill = path.join(home, 'skills', '86-ultimate-funnel-ai');
const state = path.join(home, 'state.json');
const realFetch = globalThis.fetch;
const realExecFile = cp.execFile;
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ENGINE = `
import json, os, sys, time
path = ${JSON.stringify(state)}
state = json.load(open(path))
state["asked"].append(sys.argv[1:] + [os.environ["MISSION_CONTROL_URL"]])
look = "--look" in sys.argv
if not look and state.get("slow"):
    time.sleep(1)
said = state.get("say")
if look:
    said = {"state": "done", "campaigns": state["campaigns"], "pages": state.get("pages", 0), "quizzes": 0, "moved": state["moved"]}
elif said is None:
    state["moved"] = True
    said = {"state": "done", "message": "Moved."}
json.dump(state, open(path, "w"))
print(json.dumps(said))
sys.exit(0 if said["state"] == "done" else 3)
`;
const engine = (over: object = {}) => fs.writeFileSync(state, JSON.stringify({ asked: [], campaigns: 0, moved: false, ...over }));
const box = () => JSON.parse(fs.readFileSync(state, 'utf8')) as { asked: string[][]; moved: boolean };
const moves = () => box().asked.filter((words) => !words.includes('--look')).length;

type Asker = { host: string; tenantId: string; companyId: string; installationId: string };
const PAIRED: Asker = { host: HOST, tenantId: 'tenant-movebutton', companyId: 'box-company', installationId: 'install-movebutton' };

async function request(method: 'GET' | 'POST', body?: unknown, subject: string | null = OWNER, { host, ...asker } = PAIRED, query = method === 'GET' ? '?what=campaigns' : '') {
  const headers: Record<string, string> = { host, 'content-type': 'application/json' };
  if (subject) {
    headers.cookie = `mc_tenant_session=${await signTenantGrant({
      purpose: 'session', ...asker, subject, host, exp: Math.floor(Date.now() / 1000) + 3600, nonce: `n-${Math.random()}`,
    })}`;
  }
  const req = new Request(`http://${host}/api/funnel-studio/link${query}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await (method === 'GET' ? GET : POST)(req as never);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}
const YES = { owner_approved: true, what: 'campaigns' };

/** An engine whose moves end only when the test says so, on a clock the test moves. A cut move is gone only after `end`. */
function heldEngine(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = t.mock.method(globalThis, 'setTimeout');
  const held = { started: 0, cut: 0, end: (_said: object | null) => {}, waits: () => clock.mock.callCount() };
  t.after(() => {
    held.end(null);
    cp.execFile = realExecFile;
    syncBuiltinESMExports();
  });
  cp.execFile = ((_file: string, args: string[], options: { timeout?: number }, callback: (err: null, stdout: string) => void) => {
    if (args.includes('--look')) {
      assert.equal(options.timeout, 30_000);
      callback(null, JSON.stringify({ state: 'done', campaigns: 0, pages: 0, quizzes: 0, moved: false }));
    } else {
      held.started += 1;
      held.end = (said) => callback(null, said ? JSON.stringify(said) : '');
      if (options.timeout) setTimeout(held.end, options.timeout, null); // as the real one ends a run at its own limit
    }
    return { kill: () => { held.cut += 1; return true; } } as unknown as cp.ChildProcess;
  }) as typeof cp.execFile;
  syncBuiltinESMExports();
  return held;
}
const turn = () => new Promise((resolve) => setImmediate(resolve));
/** Lets what is already under way go on; the held clock does not move. Not for a sign-in: that is checked on another thread. */
const settle = async () => { for (let i = 0; i < 50; i += 1) await turn(); };
/** The request once it waits for the move, its own time running on the held clock, and whether it has its answer yet. */
const watched = async (held: ReturnType<typeof heldEngine>, body: object) => {
  const [before, giveUp] = [held.waits(), Date.now() + 10_000];
  const asked = { answer: request('POST', body), done: false };
  void asked.answer.finally(() => { asked.done = true; });
  while (held.waits() === before && !asked.done && Date.now() < giveUp) await turn();
  assert.equal(held.waits(), before + 1, 'the request waits its own time for the move');
  return asked;
};
const LINK = { owner_approved: true };

test('linking an empty box bounds its automatic move separately from the owner-pressed move', async (t) => {
  const engineHeld = heldEngine(t);
  for (const [body, limit, status] of [[LINK, 30_000, 201], [YES, 90_000, 503]] as const) {
    const asked = await watched(engineHeld, body);
    t.mock.timers.tick(limit - 1);
    await settle();
    assert.equal(asked.done, false, `it waits ${limit} ms`);
    t.mock.timers.tick(1);
    assert.equal((await asked.answer).status, status);
    engineHeld.end(null);
    await settle();
  }
  assert.deepEqual([engineHeld.started, engineHeld.cut], [2, 2]);
});

test('a link and the owner\'s press share one move, and each waits its own time for it', async (t) => {
  const engineHeld = heldEngine(t);

  // The link's move is running when the owner presses: the link ends at its 30 seconds, the owner is not cut off with it.
  const link = await watched(engineHeld, LINK);
  t.mock.timers.tick(20_000);
  const press = await watched(engineHeld, YES);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual([link.done, press.done], [true, false]);
  assert.deepEqual((await link.answer).json, { linked: true, nothing_to_move: false });
  t.mock.timers.tick(79_999); // one millisecond before the owner's own 90 seconds are over
  await settle();
  assert.deepEqual([press.done, engineHeld.started, engineHeld.cut], [false, 1, 0]);
  engineHeld.end({ state: 'done' });
  assert.deepEqual(await press.answer, { status: 200, json: { moved: true } });

  // The other way round: the owner's move is running when a link comes, and the link is not held past its 30 seconds.
  const first = await watched(engineHeld, YES);
  const second = await watched(engineHeld, LINK);
  t.mock.timers.tick(30_000);
  await settle();
  assert.deepEqual([first.done, second.done, engineHeld.started], [false, true, 2]);

  // The last one waiting is gone: the move is cut, and a press while it is still ending starts the next one only after it.
  t.mock.timers.tick(60_000);
  assert.equal((await first.answer).status, 503);
  const again = await watched(engineHeld, YES);
  await settle();
  assert.equal(engineHeld.started, 2, 'no second move beside one that is still ending');
  engineHeld.end(null);
  await settle();
  assert.deepEqual([again.done, engineHeld.started], [false, 3]);
  engineHeld.end({ state: 'done' });
  assert.equal((await again.answer).status, 200);
});

beforeEach(async () => {
  fs.mkdirSync(path.join(skill, 'ufa', 'campaign', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(skill, 'ufa', 'campaign', 'commands', 'run.py'), ENGINE);
  engine();
  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  globalThis.fetch = (async (url: unknown) =>
    String(url).endsWith('/api/pair')
      ? json({ ok: true, box: { box_id: 'box_movebutton', company_id: 'company_movebutton' } }, 201)
      : json({ ok: true, session: { token: 'planted-app-session-token-0000' } }, 200)) as typeof fetch;
  await pairFunnelStudio({ code: 'one-time-code-1234567890' });
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(home, { recursive: true, force: true });
});

test('the owner sees how many campaigns the box holds; looking moves nothing', async () => {
  engine({ campaigns: 3, pages: 2 });
  assert.deepEqual(await request('GET'), { status: 200, json: { campaigns: 3, pages: 2, quizzes: 0, moved: false } });
  assert.deepEqual(box().asked, [['move', '--client', 'box-company', '--look', 'http://127.0.0.1:4321']]);
});

test('the yes starts the engine\'s own move; two presses at once start it once', async () => {
  engine({ campaigns: 3, slow: true });
  const both = await Promise.all([request('POST', YES), request('POST', YES)]);
  assert.deepEqual(both, [{ status: 200, json: { moved: true } }, { status: 200, json: { moved: true } }]);
  assert.deepEqual(box().asked, [['move', '--client', 'box-company', '--campaigns-only', 'http://127.0.0.1:4321']]);
});

test('nobody but the registered owner, nothing without the yes, nothing before pairing', async () => {
  for (const subject of [null, 'not_the_owner']) {
    assert.equal((await request('GET', undefined, subject)).status, 403);
    assert.equal((await request('POST', YES, subject)).status, 403);
  }
  assert.equal((await request('POST', { what: 'campaigns' })).status, 400);
  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  assert.equal((await request('GET')).json.error, 'not_connected');
  assert.equal((await request('POST', YES)).json.error, 'not_connected');
  assert.deepEqual(box().asked, []);
});

test('on a Command Center several companies share, only the paired company sees the counts and starts the move', async (t) => {
  const oneCompany = process.env.MC_TENANT_REGISTRY_JSON;
  t.after(() => { process.env.MC_TENANT_REGISTRY_JSON = oneCompany; });
  const other: Asker = { host: 'cc.other.test', tenantId: 'tenant-other', companyId: 'other-company', installationId: 'install-other' };
  const { host, ...registration } = other;
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({ ...JSON.parse(oneCompany!), [host]: { ...registration, kind: 'self', subjects: ['owner_other'] } });
  const askAll = async (asker: Asker, subject: string) => [
    await request('GET', undefined, subject, asker),
    await request('GET', undefined, subject, asker, ''),
    await request('POST', YES, subject, asker),
    await request('POST', { owner_approved: true }, subject, asker),
  ];
  const NOT_YOURS = { status: 403, json: { error: 'move_other_company', message: 'That is not the company this Command Center is connected to the app for.' } };
  let sent = 0;
  const app = globalThis.fetch;
  globalThis.fetch = ((...call: Parameters<typeof fetch>) => { sent += 1; return app(...call); }) as typeof fetch;

  engine({ campaigns: 3, pages: 2 });
  assert.deepEqual(await askAll(other, 'owner_other'), Array(4).fill(NOT_YOURS), 'neither the counts nor the paired company');
  assert.deepEqual([box().asked, sent], [[], 0], 'the engine was not asked and nothing was sent to the app');

  assert.deepEqual((await askAll(PAIRED, OWNER)).map((answer) => answer.status), [200, 200, 200, 201], 'the paired company works as before');

  // A paired address that can not be read, or that no company is registered at: nobody is known to be the right one.
  engine({ campaigns: 3 });
  sent = 0;
  for (const address of ['', 'not an address', 'https://cc.gone.test']) {
    getDb().prepare('UPDATE funnel_studio_pairing SET box_address = ?').run(address);
    assert.deepEqual([...(await askAll(other, 'owner_other')), ...(await askAll(PAIRED, OWNER))], Array(8).fill(NOT_YOURS), address);
  }
  getDb().exec('ALTER TABLE funnel_studio_pairing RENAME TO pairing_away');
  try {
    const unread = { status: 500, json: { error: 'link_failed', message: 'The Funnel Studio connection on this box could not be read.' } };
    assert.deepEqual(await askAll(other, 'owner_other'), Array(4).fill(unread));
  } finally {
    getDb().exec('ALTER TABLE pairing_away RENAME TO funnel_studio_pairing');
  }
  // The asker's own address belongs to no company any more.
  process.env.MC_TENANT_REGISTRY_JSON = oneCompany;
  assert.equal((await request('GET', undefined, 'owner_other', other)).json.error, 'tenant_identity_required');
  assert.deepEqual([box().asked, sent], [[], 0]);
});

test('a failure is said in plain words and the next press works', async () => {
  engine({ campaigns: 1, say: { state: 'refused', message: 'Campaign run-a has a job running (job-1, waiting). Wait for the job to end or stop it before moving.' } });
  const busy = await request('POST', YES);
  assert.deepEqual([busy.status, busy.json.error], [409, 'job_running']);
  assert.match(String(busy.json.message), /work running on this box, so nothing was moved.*press again/);
  const words = 'This box is no longer paired. Nothing was changed.';
  engine({ campaigns: 1, say: { state: 'refused', message: words } });
  assert.deepEqual(await request('POST', YES), { status: 409, json: { error: 'move_failed', message: words } });
  engine({ campaigns: 1 });
  assert.equal((await request('POST', YES)).status, 200);

  fs.writeFileSync(path.join(skill, 'ufa', 'campaign', 'commands', 'run.py'), 'raise SystemExit("broken")\n');
  assert.match(String((await request('POST', YES)).json.message), /Press again/);
  fs.rmSync(skill, { recursive: true });
  const missing = await request('GET');
  assert.equal(missing.status, 503);
  assert.match(String(missing.json.message), /nothing was changed.*update this box/);
});

test('a new client: linking a box with no campaign tells the app so, and a box that holds something is asked first', async () => {
  const linked = await request('POST', { owner_approved: true });
  assert.deepEqual(linked, { status: 201, json: { linked: true, nothing_to_move: true } });
  assert.equal(moves(), 1);
  assert.equal((await request('POST', { owner_approved: true })).json.nothing_to_move, true);
  assert.equal(moves(), 1, 'the same press again moves nothing again');

  for (const holds of [{ campaigns: 1 }, { pages: 1 }]) {
    engine(holds);
    assert.deepEqual((await request('POST', { owner_approved: true })).json, { linked: true, nothing_to_move: false });
    assert.equal(moves(), 0, 'nothing is moved without the owner\'s own yes to it');
  }
  engine({ say: { state: 'failed', message: 'It failed.' } });
  assert.deepEqual(await request('POST', { owner_approved: true }), { status: 201, json: { linked: true, nothing_to_move: false } });
});

test('the card counts, moves only on the yes, says a failure and can be pressed again', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: `https://${HOST}/settings` });
  Object.assign(globalThis, { window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { default: FunnelStudioConnect } = await import('../../src/components/settings/FunnelStudioConnect');
  const answers = [
    json({ campaigns: 3, pages: 1, quizzes: 0, moved: false }, 200),
    json({ error: 'move_failed', message: 'The app is getting ready.' }, 503),
    json({ moved: true }, 200),
  ];
  const seen: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`.trim());
    return answers.shift();
  }) as typeof fetch;
  const page = dom.window.document.body.appendChild(dom.window.document.createElement('div'));
  const root = createRoot(page);
  const press = (label: string) => React.act(async () => {
    const button = [...page.querySelectorAll('button')].find((b) => b.textContent === label);
    assert.ok(button, `button ${label}`);
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  await React.act(async () => { root.render(React.createElement(FunnelStudioConnect, { initialStatus: { connected: true } })); });
  await press('Move my campaigns from this box');
  assert.match(page.textContent ?? '', /This box holds 3 campaigns\..*1 page and 0 quizzes.*stay here/);
  assert.deepEqual(seen, ['GET /api/funnel-studio/link?what=campaigns']);
  await press('Yes, move them');
  assert.match(page.textContent ?? '', /The app is getting ready\./);
  await press('Yes, move them');
  assert.equal(seen.at(-1), 'POST /api/funnel-studio/link {"owner_approved":true,"what":"campaigns"}');
  assert.match(page.textContent ?? '', /Your campaigns are in Funnel Studio/);
  await React.act(async () => { root.unmount(); });
});
