/**
 * funnel-runs-routes.test.ts — F52 Command Center routes for Ultimate Funnel AI.
 *
 * Drives the REAL route handlers against an isolated database (never the live
 * board), with fixtures only: no credential is read from disk, no provider is
 * called, no browser is opened. Test names carry the acceptance row they prove:
 *
 *   F52-A1  caller-controlled ids checked against the server scope on each handler
 *   F52-A2  fail closed for missing production authentication
 *   F52-A3  rejected requests write no projection row
 *   F52-A4  census numbers, bearer list and route tests agree; ufa-tick disabled
 *   F52-A5  step/card/mode stored once, ordered, after cursor, mode, pending, app/open_path
 *   F52-A6  actions: owner or bearer, recorded once, pending until step event, launcher, disabled
 *   F52-A7  board writer once per new event / never on replay / failure is contained / cards per company / switch off
 *   F52-A8  the one engine resolver (Mac, server, declared), missing reads disabled
 *   F52-A9  the command list is one list and never more than the engine registry; surfaces show rule
 *   F52-A10 route and the exported funnel-events function give the same answer
 *
 * Run: node --import tsx --import ./tests/setup/no-owner-telegram.ts --import
 *      ./tests/setup/tmp-sandbox.ts --import ./tests/setup/no-real-launchctl.ts
 *      --test tests/unit/funnel-runs-routes.test.ts
 */

delete process.env.DISABLE_UFA_TICK;
delete process.env.FUNNEL_BOARD_DISABLED;
delete process.env.WEBHOOK_SECRET;
delete process.env.CC_WEBHOOK_SECRET;
delete process.env.OPENCLAW_ROOT;
delete process.env.OPENCLAW_PLATFORM;
delete process.env.F52_SCRIPT_LOG;
delete process.env.INTERVIEW_TENANT_TRUST_LOCAL;

import './_isolated-db'; // must stay the first import that can reach the database

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { getDb, queryOne, run } from '../../src/lib/db';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { BEARER_REQUIRED_WRITE_ROUTES, requiresBearerForWrite } from '../../src/lib/bearer-required-routes';
import {
  clientLedger,
  getFunnelEvent,
  recordFunnelEvent,
  recordReportReceipt,
} from '../../src/lib/funnel-runs';
import { listFunnelCards } from '../../src/lib/funnel-board';
import { storeFunnelEvent } from '../../src/lib/funnel-events';
import { FUNNEL_COMMANDS, isFunnelCommand, funnelCommandTarget, checkFunnelCommandInputs } from '../../src/lib/funnel-commands';
import {
  FUNNEL_APP_TURNED_ON,
  FUNNEL_MENU_LABEL,
  FUNNEL_MENU_SHOW_RULE,
  FUNNEL_OPEN_PATH_PREFIX,
  funnelOpenPath,
} from '../../src/lib/funnel-surfaces';
import { funnelSkillFolder, resolveFunnelEngine, resolveFunnelScript } from '../../src/lib/funnel-engine-path';
import { launchPendingCommands, runFunnelTick, FUNNEL_TICK_KILL_SWITCH } from '../../src/lib/jobs/funnel-tick';
import { POST as registerPOST } from '../../src/app/api/funnel-runs/route';
import { GET as readGET } from '../../src/app/api/funnel-runs/[id]/route';
import { POST as eventsPOST } from '../../src/app/api/funnel-runs/[id]/events/route';
import { POST as actionsPOST } from '../../src/app/api/funnel-runs/[id]/actions/route';
import { GET as reportsGET } from '../../src/app/api/funnel-runs/[id]/reports/route';

getDb();

// ---------------------------------------------------------------------------
// Fixtures: two client hosts, the operator bearer and a registered owner
// ---------------------------------------------------------------------------

const OWNER = 'owner@client.test';
const TOKEN = 'funnel-routes-bearer-token';
const SESSION_SECRET = 'funnel-routes-session-secret';

interface Tenant {
  host: string;
  tenantId: string;
  companyId: string;
  installationId: string;
}

const TENANT_A: Tenant = { host: 'cc.funnel-a.test', tenantId: 'tenant-a', companyId: 'company-a', installationId: 'install-a' };
const TENANT_B: Tenant = { host: 'cc.funnel-b.test', tenantId: 'tenant-b', companyId: 'company-b', installationId: 'install-b' };

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  [TENANT_A.host]: { tenantId: TENANT_A.tenantId, companyId: TENANT_A.companyId, kind: 'self', installationId: TENANT_A.installationId, subjects: [OWNER] },
  [TENANT_B.host]: { tenantId: TENANT_B.tenantId, companyId: TENANT_B.companyId, kind: 'self', installationId: TENANT_B.installationId, subjects: [OWNER] },
});
process.env.MC_TENANT_SESSION_SECRET = SESSION_SECRET;
process.env.MC_API_TOKEN = TOKEN;

const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

interface Auth { bearer?: string; cookie?: string }
const BEARER: Auth = { bearer: TOKEN };

const cookieCache = new Map<string, string>();
async function cookieFor(tenant: Tenant, subject: string = OWNER): Promise<string> {
  const key = `${tenant.host}|${subject}`;
  const cached = cookieCache.get(key);
  if (cached) return cached;
  const jwt = await signTenantGrant({
    purpose: 'session',
    tenantId: tenant.tenantId,
    companyId: tenant.companyId,
    subject,
    host: tenant.host,
    installationId: tenant.installationId,
    exp: Date.now() / 1000 + 3600,
    nonce: `n-${randomUUID()}`,
  });
  const cookie = `mc_tenant_session=${jwt}`;
  cookieCache.set(key, cookie);
  return cookie;
}

function seedCompany(companyId: string): void {
  const now = new Date().toISOString();
  run('INSERT OR IGNORE INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [
    companyId,
    `Company ${companyId}`,
    companyId,
    now,
    now,
  ]);
  for (const suffix of ['ws', 'marketing']) {
    run('INSERT OR IGNORE INTO workspaces (id, slug, name, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
      `${companyId}-${suffix}`,
      `${companyId}-${suffix}`,
      suffix === 'ws' ? 'Main' : 'Marketing',
      companyId,
      now,
      now,
    ]);
  }
}
seedCompany('company-a');
seedCompany('company-b');

interface RequestInitShape {
  method?: string;
  bearer?: string;
  cookie?: string;
  body?: unknown;
  signature?: string;
  headers?: Record<string, string>;
}

function req(tenant: Tenant, urlPath: string, init: RequestInitShape = {}): NextRequest {
  const headers: Record<string, string> = { host: tenant.host, 'content-type': 'application/json', ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  if (init.signature) headers['x-webhook-signature'] = init.signature;
  const rawBody = init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
  return new NextRequest(`http://${tenant.host}${urlPath}`, { method: init.method ?? 'GET', headers, body: rawBody });
}

const paramsFor = (id: string) => ({ params: Promise.resolve({ id }) });

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

interface CallResult { status: number; body: Record<string, unknown> }

async function postRegister(tenant: Tenant, body: unknown, auth: Auth = BEARER, extra: Partial<RequestInitShape> = {}): Promise<CallResult> {
  const res = await registerPOST(req(tenant, '/api/funnel-runs', { method: 'POST', body, ...auth, ...extra }));
  return { status: res.status, body: await jsonOf(res) };
}
async function postEvent(tenant: Tenant, runId: string, event: unknown, auth: Auth = BEARER, extra: Partial<RequestInitShape> = {}): Promise<CallResult> {
  const res = await eventsPOST(
    req(tenant, `/api/funnel-runs/${encodeURIComponent(runId)}/events`, { method: 'POST', body: event, ...auth, ...extra }),
    paramsFor(runId),
  );
  return { status: res.status, body: await jsonOf(res) };
}
async function getRun(tenant: Tenant, runId: string, auth: Auth = BEARER, query = ''): Promise<CallResult> {
  const res = await readGET(req(tenant, `/api/funnel-runs/${encodeURIComponent(runId)}${query}`, { ...auth }), paramsFor(runId));
  return { status: res.status, body: await jsonOf(res) };
}
async function postAction(tenant: Tenant, runId: string, body: unknown, auth: Auth = BEARER): Promise<CallResult> {
  const res = await actionsPOST(
    req(tenant, `/api/funnel-runs/${encodeURIComponent(runId)}/actions`, { method: 'POST', body, ...auth }),
    paramsFor(runId),
  );
  return { status: res.status, body: await jsonOf(res) };
}
async function getReports(tenant: Tenant, runId: string, auth: Auth = BEARER, query = ''): Promise<CallResult> {
  const res = await reportsGET(req(tenant, `/api/funnel-runs/${encodeURIComponent(runId)}/reports${query}`, { ...auth }), paramsFor(runId));
  return { status: res.status, body: await jsonOf(res) };
}

const newRunId = (prefix = 'run') => `${prefix}-${randomUUID()}`;

function campaignFor(tenant: Tenant, runId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: '1.0',
    client_id: tenant.companyId,
    workspace_id: `${tenant.companyId}-ws`,
    location_id: 'location-a',
    run_id: runId,
    revision: 1,
    offer_revision: 1,
    build_state: 'draft',
    provider_delivery_state: 'absent',
    experiment_state: 'none',
    working_mode: 'do_it_for_me',
    ...over,
  };
}

interface RegisterOptions {
  campaign?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  auth?: Auth;
  expectStatus?: number;
}

async function registerRun(tenant: Tenant, runId: string, opts: RegisterOptions = {}): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    event_id: `run:${runId}`,
    campaign: campaignFor(tenant, runId, opts.campaign),
    binding_id: 'binding-a',
    ...(opts.extra ?? {}),
  };
  const out = await postRegister(tenant, body, opts.auth ?? BEARER);
  assert.equal(out.status, opts.expectStatus ?? 201, `register ${runId} answered ${out.status}: ${JSON.stringify(out.body)}`);
  return (out.body.run ?? {}) as Record<string, unknown>;
}

function stepEvent(tenant: Tenant, runId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: '1.0',
    client_id: tenant.companyId,
    workspace_id: `${tenant.companyId}-ws`,
    location_id: 'location-a',
    run_id: runId,
    event_id: `ev-step-${randomUUID()}`,
    occurred_at: '2026-12-22T14:30:00Z',
    event_type: 'step',
    step: 'page.design',
    state: 'now',
    line: 'Working on the page: headline',
    ...over,
  };
}

function cardEvent(tenant: Tenant, runId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: '1.0',
    client_id: tenant.companyId,
    workspace_id: `${tenant.companyId}-ws`,
    location_id: 'location-a',
    run_id: runId,
    event_id: `ev-card-${randomUUID()}`,
    occurred_at: '2026-12-22T14:31:00Z',
    event_type: 'card',
    card_kind: 'ad',
    record: { kind: 'ad_set', id: 'ad-set-1' },
    title: 'Your ads',
    state: 'draft',
    content: { lines: ['Ready for you to look at'] },
    next_actions: [],
    ...over,
  };
}

function modeEvent(tenant: Tenant, runId: string, workingMode: string, eventId = `ev-mode-${randomUUID()}`): Record<string, unknown> {
  return {
    schema_version: '1.0',
    client_id: tenant.companyId,
    workspace_id: `${tenant.companyId}-ws`,
    location_id: 'location-a',
    run_id: runId,
    event_id: eventId,
    occurred_at: '2026-12-22T14:32:00Z',
    event_type: 'mode',
    body: { working_mode: workingMode },
  };
}

function rowCount(table: string, where = '1=1', params: unknown[] = []): number {
  return queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params)?.n ?? 0;
}

function dbCounts(): Record<string, number> {
  const tables = ['funnel_runs', 'funnel_events', 'funnel_report_receipts', 'tasks', 'campaigns', 'events'];
  return Object.fromEntries(tables.map((t) => [t, rowCount(t)]));
}

function boardMarkerCount(companyId: string, eventId: string): number {
  return rowCount('events', 'id = ?', [`funnel-board:${companyId}:${eventId}`]);
}

function commandQueueCount(companyId: string): number {
  return rowCount(
    "events",
    "type = 'funnel_command' AND json_valid(metadata) AND json_extract(metadata, '$.company_id') = ?",
    [companyId],
  );
}

const COMMAND_KEYS = [
  'schema_version', 'client_id', 'workspace_id', 'location_id', 'run_id', 'command_id', 'request_key',
  'source_channel', 'principal', 'binding_id', 'action', 'target', 'expected_revision', 'inputs', 'approval_refs',
];

function assertCommandShape(command: Record<string, unknown>): void {
  for (const key of COMMAND_KEYS) assert.ok(key in command, `command has ${key}`);
  assert.equal(command.schema_version, '1.0');
  for (const key of ['client_id', 'workspace_id', 'location_id', 'run_id', 'command_id', 'request_key', 'binding_id']) {
    assert.ok(ID_RE.test(String(command[key])), `command.${key} is an id`);
  }
  assert.ok(['chat', 'command_line', 'command_center', 'schedule'].includes(String(command.source_channel)));
  const principal = command.principal as Record<string, unknown>;
  assert.ok(['owner', 'agent', 'engine'].includes(String(principal.kind)));
  assert.ok(ID_RE.test(String(principal.id)));
  const target = command.target as Record<string, unknown>;
  assert.ok(ID_RE.test(String(target.kind)));
  assert.ok(ID_RE.test(String(target.id)));
  assert.ok(Number.isInteger(command.expected_revision) && (command.expected_revision as number) >= 0);
  assert.ok(typeof command.inputs === 'object' && command.inputs !== null && !Array.isArray(command.inputs));
  assert.ok(Array.isArray(command.approval_refs));
}

const RUN_VIEW_KEYS = ['app', 'events', 'mode', 'open_path', 'pending_actions'];

/** A fake installed Skill 86 whose two scripts append their argv and cwd to a log file. */
interface FakeEngine { root: string; skillFolder: string; log: string }
function fakeEngine(withPending = true): FakeEngine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f52-engine-'));
  const skillFolder = path.join(root, 'skills', '86-ultimate-funnel-ai');
  const schedulerDir = path.join(skillFolder, 'ufa', 'operations', 'scheduler');
  fs.mkdirSync(schedulerDir, { recursive: true });
  const script =
    "import json, os, sys\n" +
    "with open(os.environ['F52_SCRIPT_LOG'], 'a', encoding='utf-8') as f:\n" +
    "    f.write(json.dumps({'argv': sys.argv, 'cwd': os.getcwd()}) + '\\n')\n";
  fs.writeFileSync(path.join(schedulerDir, 'tick.py'), script);
  if (withPending) {
    const pendingDir = path.join(skillFolder, 'ufa', 'campaign', 'commands');
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.writeFileSync(path.join(pendingDir, 'pending.py'), script);
  }
  return { root, skillFolder, log: path.join(root, 'script-log.jsonl') };
}

interface LogLine { argv: string[]; cwd: string }
function readScriptLog(log: string): LogLine[] {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogLine);
}

async function waitForLog(log: string, lines: number, timeoutMs = 6000): Promise<LogLine[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = readScriptLog(log);
    if (found.length >= lines) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return readScriptLog(log);
}

function useFakeEngine(engine: FakeEngine): void {
  process.env.OPENCLAW_ROOT = engine.root;
  process.env.F52_SCRIPT_LOG = engine.log;
  delete process.env.OPENCLAW_PLATFORM;
  delete process.env.DISABLE_UFA_TICK;
}

// ---------------------------------------------------------------------------
// F52-A1 — caller-controlled ids are checked against the server scope
// ---------------------------------------------------------------------------

test('F52-A1 caller-controlled ids are checked against server scope on each handler', async () => {
  const runA = newRunId('scope-a');
  const runB = newRunId('scope-b');
  await registerRun(TENANT_A, runA);
  await registerRun(TENANT_B, runB);
  const cookieA = await cookieFor(TENANT_A);
  const cookieB = await cookieFor(TENANT_B);
  const before = dbCounts();

  // Registration: another company's client_id or workspace is refused before any write.
  const badRun1 = newRunId('bad');
  const wrongClient = await postRegister(TENANT_A, {
    event_id: `run:${badRun1}`,
    campaign: campaignFor(TENANT_A, badRun1, { client_id: 'company-b' }),
  });
  assert.equal(wrongClient.status, 403);
  assert.equal(wrongClient.body.error, 'scope_mismatch');
  const badRun2 = newRunId('bad');
  const wrongWorkspace = await postRegister(TENANT_A, {
    event_id: `run:${badRun2}`,
    campaign: campaignFor(TENANT_A, badRun2, { workspace_id: 'company-b-ws' }),
  });
  assert.equal(wrongWorkspace.status, 403);
  const wrongFlatClient = await postRegister(TENANT_A, {
    run_id: newRunId('bad'), request_key: 'req-bad-client', location_id: 'location-a', client_id: 'company-b',
  });
  assert.equal(wrongFlatClient.status, 403);

  // Events: every caller-controlled id is checked against the run's verified scope.
  const base = stepEvent(TENANT_A, runA);
  const cases: Array<[string, Record<string, unknown>]> = [
    ['client_id', { ...base, client_id: 'company-b' }],
    ['location_id', { ...base, location_id: 'location-b' }],
    ['run_id', { ...base, run_id: runB }],
    ['workspace_id', { ...base, workspace_id: 'company-b-ws' }],
  ];
  for (const [field, event] of cases) {
    const out = await postEvent(TENANT_A, runA, event);
    assert.equal(out.status, 403, `${field} outside scope is refused: ${JSON.stringify(out.body)}`);
    assert.equal(out.body.error, 'scope_mismatch');
  }
  // Another company's caller cannot even address the run.
  const crossEvent = await postEvent(TENANT_B, runA, stepEvent(TENANT_B, runA));
  assert.equal(crossEvent.status, 404);

  // Reads and reports: another company's run id reads exactly like an unknown one.
  assert.equal((await getRun(TENANT_B, runA, BEARER)).status, 404);
  assert.equal((await getRun(TENANT_B, runA, { cookie: cookieB })).status, 404);
  assert.equal((await getRun(TENANT_A, runB, BEARER)).status, 404);
  assert.equal((await getReports(TENANT_B, runA, BEARER)).status, 404);
  assert.equal((await getReports(TENANT_A, runB, { cookie: cookieA })).status, 404);

  // Actions: the run must be in the caller's company, and workspace/binding cannot move off the run.
  const crossAction = await postAction(TENANT_B, runA, { action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' } }, { cookie: cookieB });
  assert.equal(crossAction.status, 404);
  const wrongActionWorkspace = await postAction(TENANT_A, runA, {
    action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, workspace_id: 'company-b-ws',
  }, { cookie: cookieA });
  assert.equal(wrongActionWorkspace.status, 403);
  const wrongActionBinding = await postAction(TENANT_A, runA, {
    action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, binding_id: 'binding-other',
  }, { cookie: cookieA });
  assert.equal(wrongActionBinding.status, 403);

  // None of the refusals wrote a projection row or touched the board.
  assert.deepEqual(dbCounts(), before);
  assert.equal(boardMarkerCount('company-a', String(base.event_id)), 0);
});

test('F52-A1 a run id held by two companies stays separate', async () => {
  const sharedRun = newRunId('shared');
  await registerRun(TENANT_A, sharedRun, { campaign: { goal: 'Goal for company A' } });
  await registerRun(TENANT_B, sharedRun, { campaign: { goal: 'Goal for company B' } });

  const readA = await getRun(TENANT_A, sharedRun, { cookie: await cookieFor(TENANT_A) });
  const readB = await getRun(TENANT_B, sharedRun, { cookie: await cookieFor(TENANT_B) });
  assert.equal(readA.status, 200);
  assert.equal(readB.status, 200);
  assert.equal(readA.body.goal, 'Goal for company A');
  assert.equal(readB.body.goal, 'Goal for company B');

  const evA = stepEvent(TENANT_A, sharedRun, { event_id: `ev-same-${sharedRun}` });
  const evB = stepEvent(TENANT_B, sharedRun, { event_id: `ev-same-${sharedRun}` });
  assert.equal((await postEvent(TENANT_A, sharedRun, evA)).status, 201);
  assert.equal((await postEvent(TENANT_B, sharedRun, evB)).status, 201);
  assert.equal(rowCount('funnel_events', 'event_id = ?', [`ev-same-${sharedRun}`]), 2);
});

// ---------------------------------------------------------------------------
// F52-A2 — fail closed for missing production authentication
// ---------------------------------------------------------------------------

test('F52-A2 fail closed for missing production authentication', async () => {
  const runId = newRunId('auth');
  await registerRun(TENANT_A, runId);
  const cookieA = await cookieFor(TENANT_A);
  const strangerCookie = await cookieFor(TENANT_A, 'mallory@evil.test');
  const before = dbCounts();

  const event = stepEvent(TENANT_A, runId);
  const action = { action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' } };
  const campaign = campaignFor(TENANT_A, newRunId('auth-new'));

  const unauthenticated: Array<[string, () => Promise<CallResult>]> = [
    ['register', () => postRegister(TENANT_A, { event_id: 'run:auth-new', campaign }, {})],
    ['events', () => postEvent(TENANT_A, runId, event, {})],
    ['read', () => getRun(TENANT_A, runId, {})],
    ['actions', () => postAction(TENANT_A, runId, action, {})],
    ['reports', () => getReports(TENANT_A, runId, {})],
  ];
  for (const [name, call] of unauthenticated) {
    const out = await call();
    assert.equal(out.status, 403, `${name} without credentials is refused`);
    assert.equal(out.body.error, 'tenant_identity_required');
  }

  // A wrong bearer, and a validly signed session for someone who is not the registered owner.
  const wrongBearer = await getRun(TENANT_A, runId, { bearer: 'not-the-token' });
  assert.equal(wrongBearer.status, 403);
  const strangers: Array<[string, () => Promise<CallResult>]> = [
    ['read', () => getRun(TENANT_A, runId, { cookie: strangerCookie })],
    ['events', () => postEvent(TENANT_A, runId, event, { cookie: strangerCookie })],
    ['actions', () => postAction(TENANT_A, runId, action, { cookie: strangerCookie })],
    ['reports', () => getReports(TENANT_A, runId, { cookie: strangerCookie })],
    ['register', () => postRegister(TENANT_A, { event_id: 'run:auth-new', campaign }, { cookie: strangerCookie })],
  ];
  for (const [name, call] of strangers) {
    const out = await call();
    assert.equal(out.status, 403, `${name} by a stranger is refused`);
    assert.equal(out.body.error, 'owner_or_bearer_required');
  }

  // Production: implicit self is off and no credential still fails closed.
  const priorNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const prodNoAuth = await getRun(TENANT_A, runId, {});
    assert.equal(prodNoAuth.status, 403);
    const prodBadHost = await postRegister(
      { ...TENANT_A, host: 'unknown-host.test' },
      { event_id: 'run:auth-new', campaign },
      BEARER,
    );
    assert.equal(prodBadHost.status, 403);
  } finally {
    if (priorNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = priorNodeEnv;
  }

  // The registered owner and the bearer are accepted (nobody else was).
  assert.equal((await getRun(TENANT_A, runId, { cookie: cookieA })).status, 200);
  assert.equal((await getRun(TENANT_A, runId, BEARER)).status, 200);

  // No rejected request wrote anything.
  assert.deepEqual(dbCounts(), before);
});

// ---------------------------------------------------------------------------
// F52-A3 — rejected requests write no projection row
// ---------------------------------------------------------------------------

test('F52-A3 rejected requests write no projection row', async () => {
  const runId = newRunId('reject');
  await registerRun(TENANT_A, runId);
  const before = dbCounts();

  // Register refusals.
  assert.equal((await postRegister(TENANT_A, '{not json', BEARER)).status, 400);
  assert.equal((await postRegister(TENANT_A, { event_id: 'run:r1', campaign: campaignFor(TENANT_A, 'r1', { schema_version: '2.0' }) })).status, 422);
  assert.equal((await postRegister(TENANT_A, { event_id: 'run:r2', campaign: { ...campaignFor(TENANT_A, 'r2'), surprise: 1 } })).status, 400);
  assert.equal((await postRegister(TENANT_A, { event_id: 'run:r3', campaign: campaignFor(TENANT_A, 'r3', { client_id: 'company-b' }) })).status, 403);
  assert.equal((await postRegister(TENANT_A, { run_id: 'r4', request_key: 'req-r4', location_id: 'location-a', authority: 'telepathy' })).status, 422);

  // Event refusals.
  assert.equal((await postEvent(TENANT_A, runId, '{not json')).status, 400);
  assert.equal((await postEvent(TENANT_A, runId, stepEvent(TENANT_A, runId, { schema_version: '9.9' }))).status, 422);
  assert.equal((await postEvent(TENANT_A, runId, stepEvent(TENANT_A, runId, { step: 'not.a.step' }))).status, 400);
  assert.equal((await postEvent(TENANT_A, runId, stepEvent(TENANT_A, runId, { state: 'maybe' }))).status, 422);
  assert.equal((await postEvent(TENANT_A, runId, modeEvent(TENANT_A, runId, 'sideways'))).status, 400);
  // A valid step, then a changed replay of the same event id is a conflict and writes nothing new.
  const stored = stepEvent(TENANT_A, runId);
  assert.equal((await postEvent(TENANT_A, runId, stored)).status, 201);
  const afterStored = dbCounts();
  assert.equal((await postEvent(TENANT_A, runId, { ...stored, line: 'Changed line' })).status, 409);
  assert.deepEqual(dbCounts(), afterStored);

  // Action refusals.
  assert.equal((await postAction(TENANT_A, runId, '{not json')).status, 400);
  assert.equal((await postAction(TENANT_A, runId, { action: 'page.publish', inputs: {} })).status, 422);
  assert.equal((await postAction(TENANT_A, runId, { action: 'campaign.set_mode', inputs: {} })).status, 400);
  assert.equal((await postAction(TENANT_A, runId, { action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, expected_revision: -1 })).status, 400);
  // The first request under a key is recorded once; changed content for the same key conflicts.
  const firstAction = await postAction(TENANT_A, runId, { action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, request_key: `rk-${runId}` });
  assert.equal(firstAction.status, 201);
  const afterAction = dbCounts();
  const conflictAction = await postAction(TENANT_A, runId, { action: 'campaign.set_mode', inputs: { working_mode: 'do_it_for_me' }, request_key: `rk-${runId}` });
  assert.equal(conflictAction.status, 409);
  assert.deepEqual(dbCounts(), afterAction);

  // The register refusals above wrote nothing either: one seeded run, one stored event, one queued command.
  assert.equal(before.funnel_runs, dbCounts().funnel_runs);
  assert.equal(rowCount('funnel_events', 'run_id = ?', [runId]), 1);
});

// ---------------------------------------------------------------------------
// F52-A4 — census, bearer list and route tests agree; ufa-tick disabled
// ---------------------------------------------------------------------------

test('F52-A4 the census, bearer list and route files agree', async () => {
  assert.equal(requiresBearerForWrite('/api/funnel-runs', 'POST'), true);
  assert.equal(requiresBearerForWrite('/api/funnel-runs/run-x/events', 'POST'), true);
  assert.equal(requiresBearerForWrite('/api/funnel-runs/run-x/actions', 'POST'), false);
  assert.equal(requiresBearerForWrite('/api/funnel-runs', 'GET'), false);
  assert.equal(requiresBearerForWrite('/api/funnel-runs/run-x/events', 'GET'), false);
  assert.equal(requiresBearerForWrite('/api/funnel-runs/run-x/reports', 'GET'), false);

  const funnelPatterns = BEARER_REQUIRED_WRITE_ROUTES.filter(
    (r) => r.test('/api/funnel-runs') || r.test('/api/funnel-runs/run-x/events') || r.test('/api/funnel-runs/run-x/actions'),
  );
  assert.equal(funnelPatterns.length, 2, 'exactly two funnel-runs bearer patterns');

  // The route files under src/app/api/funnel-runs hold three mutating handlers, all POST.
  const root = path.resolve(process.cwd(), 'src/app/api/funnel-runs');
  const routeFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'route.ts') routeFiles.push(full);
    }
  };
  walk(root);
  assert.equal(routeFiles.length, 5, 'five route files, no sixth route');
  const mutating: Array<{ path: string; methods: string[] }> = [];
  const exportRe = /export\s+(?:async\s+)?function\s+(POST|PATCH|PUT|DELETE)\b/g;
  for (const file of routeFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const methods: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = exportRe.exec(src)) !== null) methods.push(m[1]);
    if (methods.length === 0) continue;
    const rel = path.relative(path.resolve(process.cwd(), 'src/app/api'), file).replace(/\/route\.ts$/, '');
    mutating.push({ path: `/api/${rel.split(path.sep).join('/')}`.replace(/\[([^\]]+)\]/g, '{id}'), methods });
  }
  assert.deepEqual(mutating.map((r) => `${r.methods.join(',')} ${r.path}`).sort(), [
    'POST /api/funnel-runs',
    'POST /api/funnel-runs/{id}/actions',
    'POST /api/funnel-runs/{id}/events',
  ]);
  for (const route of mutating) {
    const expected = route.path !== '/api/funnel-runs/{id}/actions';
    assert.equal(requiresBearerForWrite(route.path, 'POST'), expected, `${route.path} bearer classification`);
  }
});

test('F52-A4 the ufa-tick job does nothing and says disabled when the script is absent or its kill switch is set', async () => {
  const { __jobFnForTests } = await import('../../src/lib/jobs/scheduler');
  const jobFn = __jobFnForTests('ufa-tick');
  assert.equal(typeof jobFn, 'function', 'ufa-tick is registered in the JOBS list');
  assert.equal(jobFn, runFunnelTick);

  // Absent script: empty OpenClaw root, no skill folder.
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'f52-empty-'));
  process.env.OPENCLAW_ROOT = emptyRoot;
  delete process.env.OPENCLAW_PLATFORM;
  delete process.env.DISABLE_UFA_TICK;
  try {
    const out = (await jobFn!()) as { skippedReason?: string };
    assert.ok(out.skippedReason, 'absent script answers a skippedReason');
    assert.ok(out.skippedReason!.startsWith('disabled'), `skippedReason says disabled: ${out.skippedReason}`);
    assert.equal(resolveFunnelScript('tick'), null);
    const pending = await launchPendingCommands('company-a');
    assert.equal(pending.status, 'disabled');
    assert.match(pending.reason ?? '', /not installed/);
  } finally {
    delete process.env.OPENCLAW_ROOT;
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }

  // Kill switch set, even with the script installed.
  const engine = fakeEngine();
  useFakeEngine(engine);
  process.env[FUNNEL_TICK_KILL_SWITCH] = '1';
  try {
    const out = (await jobFn!()) as { skippedReason?: string };
    assert.ok(out.skippedReason?.startsWith('disabled'), 'kill switch answers disabled');
    assert.match(out.skippedReason!, /DISABLE_UFA_TICK/);
    assert.equal(fs.existsSync(engine.log), false, 'no script was started');
    const pending = await launchPendingCommands('company-a', 'run-a');
    assert.equal(pending.status, 'disabled');
    assert.match(pending.reason ?? '', /DISABLE_UFA_TICK/);
    assert.equal(fs.existsSync(engine.log), false, 'the actions launcher starts nothing either');
  } finally {
    delete process.env.DISABLE_UFA_TICK;
    delete process.env.OPENCLAW_ROOT;
    delete process.env.F52_SCRIPT_LOG;
    fs.rmSync(engine.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// F52-A5 — step, card and mode events: once, in order, after cursor, mode,
// pending_actions, app and open_path from funnel-surfaces.ts
// ---------------------------------------------------------------------------

test('F52-A5 step, card and mode events are stored once and read in order with mode, pending_actions, app and open_path', async () => {
  const runId = newRunId('events');
  await registerRun(TENANT_A, runId);

  const e1 = stepEvent(TENANT_A, runId, { event_id: `ev1-${runId}` });
  const e2 = cardEvent(TENANT_A, runId, { event_id: `ev2-${runId}` });
  const e3 = modeEvent(TENANT_A, runId, 'drive_it_myself', `ev3-${runId}`);

  for (const event of [e1, e2, e3]) {
    const out = await postEvent(TENANT_A, runId, event);
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.equal(out.body.replayed, false);
  }
  // Replaying each event twice changes nothing and is not a second write.
  for (const event of [e1, e2, e3, e1, e2, e3]) {
    const replay = await postEvent(TENANT_A, runId, event);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal((replay.body.board as Record<string, unknown>).reason, 'replay');
  }
  assert.equal(rowCount('funnel_events', 'run_id = ?', [runId]), 3, 'three events stored once each');

  // The engine's read: exactly the frozen run_view shape, events in stored order.
  const view = await getRun(TENANT_A, runId, BEARER);
  assert.equal(view.status, 200);
  assert.deepEqual(Object.keys(view.body).sort(), RUN_VIEW_KEYS);
  const events = view.body.events as Array<Record<string, unknown>>;
  assert.deepEqual(events.map((e) => e.event_id), [e1.event_id, e2.event_id, e3.event_id]);
  assert.equal(view.body.mode, 'drive_it_myself');
  assert.deepEqual(view.body.pending_actions, []);
  assert.equal(view.body.app, FUNNEL_APP_TURNED_ON);
  assert.equal(view.body.app, false);
  assert.equal(view.body.open_path, funnelOpenPath(runId));
  // F118: the open path is the Funnel Studio frame page with the run in `campaign`.
  assert.equal(view.body.open_path, `${FUNNEL_OPEN_PATH_PREFIX}?campaign=${encodeURIComponent(runId)}`);

  // Only the events stored after a given event; mode and the rest stay for the whole run.
  const after = await getRun(TENANT_A, runId, BEARER, `?after=${encodeURIComponent(String(e1.event_id))}`);
  assert.equal(after.status, 200);
  assert.deepEqual(Object.keys(after.body).sort(), RUN_VIEW_KEYS);
  assert.deepEqual((after.body.events as Array<Record<string, unknown>>).map((e) => e.event_id), [e2.event_id, e3.event_id]);
  assert.equal(after.body.mode, 'drive_it_myself');
  const afterLast = await getRun(TENANT_A, runId, BEARER, `?after=${encodeURIComponent(String(e3.event_id))}`);
  assert.deepEqual(afterLast.body.events, []);
  assert.equal(afterLast.body.mode, 'drive_it_myself', 'mode is not filtered by after');
  // An unknown after id returns all of them (F51's rule).
  const afterUnknown = await getRun(TENANT_A, runId, BEARER, '?after=no-such-event');
  assert.equal((afterUnknown.body.events as unknown[]).length, 3);

  // The latest mode wins when more than one mode event is stored.
  const e4 = modeEvent(TENANT_A, runId, 'do_it_for_me', `ev4-${runId}`);
  assert.equal((await postEvent(TENANT_A, runId, e4)).status, 201);
  const latest = await getRun(TENANT_A, runId, BEARER);
  assert.equal(latest.body.mode, 'do_it_for_me');

  // No mode event at all: the run's stored working mode is the mode.
  const quietRun = newRunId('quiet');
  await registerRun(TENANT_A, quietRun, { campaign: { working_mode: 'drive_it_myself' } });
  const quiet = await getRun(TENANT_A, quietRun, BEARER);
  assert.equal(quiet.body.mode, 'drive_it_myself');
  assert.deepEqual(quiet.body.events, []);
});

test('F54FU5-A2 F54FU5-A3 the mode is the mode event with the latest event time, and a late older one changes nothing but the event list', async () => {
  const runId = newRunId('late-mode');
  await registerRun(TENANT_A, runId);
  const owner = { cookie: await cookieFor(TENANT_A) };
  const told = (mode: string, time: string) => ({ ...modeEvent(TENANT_A, runId, mode), occurred_at: `2026-12-22T${time}:00Z` });
  const send = async (event: Record<string, unknown>) => assert.equal((await postEvent(TENANT_A, runId, event)).status, 201);
  const modeNow = async (query = '') => (await getRun(TENANT_A, runId, BEARER, query)).body.mode;

  // In order, the last one stored is the latest one.
  await send(told('do_it_for_me', '14:00'));
  const newest = told('drive_it_myself', '14:10');
  await send(newest);
  const before = (await getRun(TENANT_A, runId, owner)).body;
  assert.equal(before.mode, 'drive_it_myself');

  const late = told('do_it_for_me', '14:05');
  await send(late);
  const after = (await getRun(TENANT_A, runId, owner)).body;
  assert.equal(after.mode, 'drive_it_myself');
  assert.deepEqual({ ...after, events: null }, { ...before, events: null });
  assert.deepEqual((after.events as Array<Record<string, unknown>>).slice(-2).map((e) => e.event_id), [newest.event_id, late.event_id], 'events stay in stored order');
  assert.equal(await modeNow(`?after=${newest.event_id}`), 'drive_it_myself');

  // Two at the same time: the one stored last. One whose mode cannot be read is passed over.
  await send(told('do_it_for_me', '14:10'));
  assert.equal(await modeNow(), 'do_it_for_me');
  assert.ok(recordFunnelEvent({ companyId: 'company-a', locationId: 'location-a' }, told('sideways', '15:00')).ok);
  assert.equal(await modeNow(), 'do_it_for_me');
});

// ---------------------------------------------------------------------------
// F52-A6 — the actions route: owner or bearer, recorded once, pending until
// answered, starts the pending-commands script, disabled when absent/switched off
// ---------------------------------------------------------------------------

test('F52-A6 the actions route accepts owner or bearer, records once, lists pending_actions until answered, starts the script', async () => {
  const engine = fakeEngine();
  useFakeEngine(engine);
  const cookieA = await cookieFor(TENANT_A);
  const queueBefore = commandQueueCount('company-a');
  try {
    const runId = newRunId('actions');
    await registerRun(TENANT_A, runId);
    const requestKey = `mode-${randomUUID()}`;

    const out = await postAction(
      TENANT_A,
      runId,
      { action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, request_key: requestKey },
      { cookie: cookieA },
    );
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.equal(out.body.ok, true);
    assert.equal(out.body.replayed, false);
    const command = out.body.command as Record<string, unknown>;
    assertCommandShape(command);
    assert.equal(command.client_id, 'company-a');
    assert.equal(command.location_id, 'location-a');
    assert.equal(command.run_id, runId);
    assert.equal(command.workspace_id, 'company-a-ws');
    assert.equal(command.binding_id, 'binding-a');
    assert.equal(command.action, 'campaign.set_mode');
    assert.deepEqual(command.target, { kind: 'campaign', id: runId });
    assert.equal(command.request_key, requestKey);
    assert.equal(command.source_channel, 'command_center');
    assert.equal((command.principal as Record<string, unknown>).kind, 'owner');
    assert.ok(String((command.principal as Record<string, unknown>).id).startsWith('owner:'));
    assert.deepEqual(command.inputs, { working_mode: 'drive_it_myself' });
    assert.deepEqual(command.approval_refs, []);
    const start = out.body.start as { status: string };
    assert.equal(start.status, 'started');

    // The pending-commands script was started through the launcher: argv and cwd prove it.
    const log = await waitForLog(engine.log, 1);
    assert.equal(log.length, 1, 'pending-commands script started once');
    assert.equal(log[0].cwd, engine.skillFolder);
    assert.ok(log[0].argv[0].endsWith('pending.py'));
    assert.deepEqual(log[0].argv.slice(1), ['--client', 'company-a', '--run', runId]);

    // Recorded once: the retry returns the same command and does not start the script again.
    const replay = await postAction(
      TENANT_A,
      runId,
      { action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, request_key: requestKey },
      { cookie: cookieA },
    );
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.deepEqual(replay.body.command, command);
    assert.equal((replay.body.start as { status: string }).status, 'replayed');
    assert.equal(commandQueueCount('company-a'), queueBefore + 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(readScriptLog(engine.log).length, 1, 'a replay starts nothing');

    // Same key with different content is a conflict.
    const conflict = await postAction(
      TENANT_A,
      runId,
      { action: 'campaign.set_mode', inputs: { working_mode: 'do_it_for_me' }, request_key: requestKey },
      { cookie: cookieA },
    );
    assert.equal(conflict.status, 409);
    assert.equal(commandQueueCount('company-a'), queueBefore + 1);

    // Pending actions: in the owner's full view and in the engine's run_view, as a checked command.
    const ownerView = await getRun(TENANT_A, runId, { cookie: cookieA });
    assert.equal(ownerView.status, 200);
    assert.deepEqual(ownerView.body.pending_actions, [command]);
    const engineView = await getRun(TENANT_A, runId, BEARER);
    assert.deepEqual(Object.keys(engineView.body).sort(), RUN_VIEW_KEYS);
    assert.deepEqual(engineView.body.pending_actions, [command]);
    assertCommandShape((engineView.body.pending_actions as Array<Record<string, unknown>>)[0]);

    // A step event carrying the command's id takes it off pending_actions.
    const answered = await postEvent(TENANT_A, runId, stepEvent(TENANT_A, runId, {
      step: 'command.run', state: 'done', line: 'Done: you are driving now.',
      command_id: command.command_id, command_outcome: 'done',
    }));
    assert.equal(answered.status, 201, JSON.stringify(answered.body));
    assert.deepEqual((await getRun(TENANT_A, runId, BEARER)).body.pending_actions, []);
    assert.deepEqual((await getRun(TENANT_A, runId, { cookie: cookieA })).body.pending_actions, []);

    // The operator bearer is also accepted; target is worked out from the action's inputs.
    const bearerAction = await postAction(TENANT_A, runId, {
      action: 'page.undo',
      inputs: { page_key: 'solo', version: 'A', revision: 2, undo_point: 1 },
      request_key: `undo-${randomUUID()}`,
    }, BEARER);
    assert.equal(bearerAction.status, 201, JSON.stringify(bearerAction.body));
    const bearerCommand = bearerAction.body.command as Record<string, unknown>;
    assertCommandShape(bearerCommand);
    assert.equal((bearerCommand.principal as Record<string, unknown>).kind, 'agent');
    assert.equal((bearerCommand.principal as Record<string, unknown>).id, 'operator:api');
    assert.deepEqual(bearerCommand.target, { kind: 'page', id: `${runId}:solo:A` });
    const log2 = await waitForLog(engine.log, 2);
    assert.equal(log2.length, 2, 'a new command starts the script again');
    assert.deepEqual(log2[1].argv.slice(1), ['--client', 'company-a', '--run', runId]);
  } finally {
    delete process.env.OPENCLAW_ROOT;
    delete process.env.F52_SCRIPT_LOG;
    fs.rmSync(engine.root, { recursive: true, force: true });
  }
});

test('F52-A6 the actions answer records "disabled" and does nothing more when the script is absent or the kill switch is set', async () => {
  const cookieA = await cookieFor(TENANT_A);
  const runId = newRunId('actions-disabled');
  await registerRun(TENANT_A, runId);

  // Script absent: an empty OpenClaw root.
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'f52-no-engine-'));
  process.env.OPENCLAW_ROOT = emptyRoot;
  delete process.env.OPENCLAW_PLATFORM;
  delete process.env.DISABLE_UFA_TICK;
  try {
    const out = await postAction(TENANT_A, runId, {
      action: 'campaign.set_mode', inputs: { working_mode: 'drive_it_myself' }, request_key: `absent-${randomUUID()}`,
    }, { cookie: cookieA });
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.equal((out.body.start as { status: string }).status, 'disabled');
    assert.match(String((out.body.start as { reason?: string }).reason), /not installed/);
    const command = out.body.command as Record<string, unknown>;
    // The command is still recorded and waits in pending_actions for the next ufa-tick.
    const view = await getRun(TENANT_A, runId, BEARER);
    assert.ok((view.body.pending_actions as Array<Record<string, unknown>>).some((c) => c.command_id === command.command_id));
  } finally {
    delete process.env.OPENCLAW_ROOT;
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }

  // Kill switch set with the script installed: still disabled, no process started.
  const engine = fakeEngine();
  useFakeEngine(engine);
  process.env[FUNNEL_TICK_KILL_SWITCH] = 'true';
  try {
    const out = await postAction(TENANT_A, runId, {
      action: 'campaign.set_mode', inputs: { working_mode: 'do_it_for_me' }, request_key: `killed-${randomUUID()}`,
    }, { cookie: cookieA });
    assert.equal(out.status, 201);
    assert.equal((out.body.start as { status: string }).status, 'disabled');
    assert.match(String((out.body.start as { reason?: string }).reason), /DISABLE_UFA_TICK/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(fs.existsSync(engine.log), false, 'no script started under the kill switch');
  } finally {
    delete process.env.DISABLE_UFA_TICK;
    delete process.env.OPENCLAW_ROOT;
    delete process.env.F52_SCRIPT_LOG;
    fs.rmSync(engine.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// F52-A7 — the board writer: once per new event, never on replay, a failure is
// contained, cards only for the caller's company, the switch off changes nothing
// ---------------------------------------------------------------------------

test('F52-A7 the events route calls the board writer once per new event and never for a replay; cards stay per company', async () => {
  const cookieA = await cookieFor(TENANT_A);
  const cookieB = await cookieFor(TENANT_B);
  const sharedRun = newRunId('board');
  await registerRun(TENANT_A, sharedRun);
  await registerRun(TENANT_B, sharedRun);

  const event = stepEvent(TENANT_A, sharedRun, { stage: 'plan', stage_state: 'working', line: 'Planning the campaign' });
  const first = await postEvent(TENANT_A, sharedRun, event);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal((first.body.board as Record<string, unknown>).applied, true);
  assert.equal(boardMarkerCount('company-a', String(event.event_id)), 1, 'board writer ran once for the new event');
  const cardsAfterFirst = listFunnelCards(sharedRun, 'company-a');
  assert.equal(cardsAfterFirst.length, 2, 'main card and the plan card');
  assert.equal((first.body.cards as unknown[]).length, 2);

  const traceBefore = JSON.stringify(cardsAfterFirst.map((c) => ({ id: c.id, status: c.status, description: c.description })));
  const replay = await postEvent(TENANT_A, sharedRun, event);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal((replay.body.board as Record<string, unknown>).reason, 'replay');
  assert.equal(boardMarkerCount('company-a', String(event.event_id)), 1, 'never a second board call on replay');
  assert.equal(
    JSON.stringify(listFunnelCards(sharedRun, 'company-a').map((c) => ({ id: c.id, status: c.status, description: c.description }))),
    traceBefore,
    'a replay moves nothing',
  );

  // A card event is stored and never makes a card of its own (no stage on the board writer).
  const card = cardEvent(TENANT_A, sharedRun, { event_id: `card-${sharedRun}` });
  const cardOut = await postEvent(TENANT_A, sharedRun, card);
  assert.equal(cardOut.status, 201);
  assert.equal((cardOut.body.board as Record<string, unknown>).applied, false);
  assert.equal(boardMarkerCount('company-a', String(card.event_id)), 0);

  // The read route returns the campaign's cards for the caller's own company only.
  const viewA = await getRun(TENANT_A, sharedRun, { cookie: cookieA });
  assert.equal(viewA.status, 200);
  const cardsA = viewA.body.cards as Array<Record<string, unknown>>;
  assert.equal(cardsA.length, 2);
  assert.ok(cardsA.every((c) => c.company_id === 'company-a'));
  assert.deepEqual(
    cardsA.map((c) => String(c.id)).sort(),
    [`ufa-${sharedRun}:main`, `ufa-${sharedRun}:plan`].sort(),
  );

  const viewB = await getRun(TENANT_B, sharedRun, { cookie: cookieB });
  assert.equal(viewB.status, 200);
  assert.deepEqual(viewB.body.cards, [], "another company with the same run id gets none of company-a's cards");

  // The engine's bare run_view cannot carry cards (frozen shape, additionalProperties false).
  const engineView = await getRun(TENANT_A, sharedRun, BEARER);
  assert.deepEqual(Object.keys(engineView.body).sort(), RUN_VIEW_KEYS);
});

test('F52-A7 a failure of the board writer does not fail the event', async () => {
  const runId = newRunId('board-fail');
  await registerRun(TENANT_A, runId);
  const event = stepEvent(TENANT_A, runId, { stage: 'pages', stage_state: 'working' });

  const answer = await storeFunnelEvent(
    { companyId: 'company-a', locationId: 'location-a', runId },
    event,
    { applyStepEvent: async () => { throw new Error('board writer is down'); } },
  );
  assert.equal(answer.ok, true);
  assert.equal(answer.status, 201);
  assert.equal(answer.replayed, false);
  assert.deepEqual(answer.board, { applied: false, reason: 'error' });
  assert.deepEqual(answer.cards, []);
  assert.deepEqual(getFunnelEvent({ companyId: 'company-a', locationId: 'location-a' }, String(event.event_id)), answer.event);
  assert.equal(boardMarkerCount('company-a', String(event.event_id)), 0, 'the failed board writer wrote nothing');
});

test('F52-A7 with the board switch off the routes answer the same and no card is touched', async () => {
  const cookieA = await cookieFor(TENANT_A);
  const runId = newRunId('board-off');
  await registerRun(TENANT_A, runId);
  process.env.FUNNEL_BOARD_DISABLED = '1';
  try {
    const event = stepEvent(TENANT_A, runId, { stage: 'ads', stage_state: 'working' });
    const out = await postEvent(TENANT_A, runId, event);
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.equal(out.body.ok, true);
    assert.equal(out.body.replayed, false);
    assert.deepEqual(out.body.board, { applied: false, reason: 'disabled' });
    assert.deepEqual(out.body.cards, []);
    assert.equal(boardMarkerCount('company-a', String(event.event_id)), 0);
    assert.equal(rowCount('campaigns', 'id = ?', [`ufa-${runId}`]), 0, 'no campaign row was made');
    assert.deepEqual(listFunnelCards(runId, 'company-a'), []);

    // The event is still stored, and both read shapes answer as they always do.
    assert.equal(rowCount('funnel_events', 'event_id = ?', [String(event.event_id)]), 1);
    const engineView = await getRun(TENANT_A, runId, BEARER);
    assert.equal(engineView.status, 200);
    assert.deepEqual(Object.keys(engineView.body).sort(), RUN_VIEW_KEYS);
    assert.equal((engineView.body.events as unknown[]).length, 1);
    const ownerView = await getRun(TENANT_A, runId, { cookie: cookieA });
    assert.equal(ownerView.status, 200);
    assert.deepEqual(ownerView.body.cards, []);
    assert.equal((ownerView.body.events as unknown[]).length, 1);
  } finally {
    delete process.env.FUNNEL_BOARD_DISABLED;
  }
});

// ---------------------------------------------------------------------------
// F52-A8 — the one engine resolver; a missing engine reads disabled
// ---------------------------------------------------------------------------

test('F52-A8 the engine resolver finds the Mac path, the server-box path and the path the box declares; a missing engine is disabled', () => {
  const savedRoot = process.env.OPENCLAW_ROOT;
  const savedPlatform = process.env.OPENCLAW_PLATFORM;
  const savedHome = process.env.HOME;
  const macHome = fs.mkdtempSync(path.join(os.tmpdir(), 'f52-mac-home-'));
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'f52-declared-empty-'));
  const partialRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'f52-declared-partial-'));
  const engine = fakeEngine();
  const partialSkill = path.join(partialRoot, 'skills', '86-ultimate-funnel-ai', 'ufa', 'operations', 'scheduler');
  fs.mkdirSync(partialSkill, { recursive: true });
  fs.writeFileSync(path.join(partialSkill, 'tick.py'), 'print("tick")\n');
  try {
    // A Mac: ~/.openclaw/skills/86-ultimate-funnel-ai
    delete process.env.OPENCLAW_ROOT;
    process.env.OPENCLAW_PLATFORM = 'mac-mini';
    process.env.HOME = macHome;
    assert.equal(funnelSkillFolder(), path.join(macHome, '.openclaw', 'skills', '86-ultimate-funnel-ai'));
    assert.equal(resolveFunnelEngine(), null, 'nothing installed there');

    // A server box: /data/.openclaw/skills/86-ultimate-funnel-ai
    delete process.env.OPENCLAW_ROOT;
    process.env.OPENCLAW_PLATFORM = 'vps-docker';
    assert.equal(funnelSkillFolder(), '/data/.openclaw/skills/86-ultimate-funnel-ai');

    // A box that declares its root: $OPENCLAW_ROOT/skills/86-ultimate-funnel-ai
    delete process.env.OPENCLAW_PLATFORM;
    process.env.OPENCLAW_ROOT = engine.root;
    assert.equal(funnelSkillFolder(), engine.skillFolder);
    assert.equal(resolveFunnelEngine()?.skillFolder, engine.skillFolder);
    assert.equal(resolveFunnelScript('tick')?.script, path.join(engine.skillFolder, 'ufa/operations/scheduler/tick.py'));
    assert.equal(resolveFunnelScript('pending')?.script, path.join(engine.skillFolder, 'ufa/campaign/commands/pending.py'));

    // Declared root with no skill folder: nothing is guessed.
    process.env.OPENCLAW_ROOT = emptyRoot;
    assert.equal(resolveFunnelEngine(), null);
    assert.equal(resolveFunnelScript('tick'), null);
    assert.equal(resolveFunnelScript('pending'), null);
    assert.equal(funnelSkillFolder(), path.join(emptyRoot, 'skills', '86-ultimate-funnel-ai'));

    // Folder present, one script missing: only the one present resolves.
    process.env.OPENCLAW_ROOT = partialRoot;
    assert.ok(resolveFunnelEngine());
    assert.ok(resolveFunnelScript('tick'));
    assert.equal(resolveFunnelScript('pending'), null);
  } finally {
    if (savedRoot === undefined) delete process.env.OPENCLAW_ROOT;
    else process.env.OPENCLAW_ROOT = savedRoot;
    if (savedPlatform === undefined) delete process.env.OPENCLAW_PLATFORM;
    else process.env.OPENCLAW_PLATFORM = savedPlatform;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(macHome, { recursive: true, force: true });
    fs.rmSync(emptyRoot, { recursive: true, force: true });
    fs.rmSync(partialRoot, { recursive: true, force: true });
    fs.rmSync(engine.root, { recursive: true, force: true });
  }
});

test('F52-A8 ufa-tick runs the tick script through the resolver, then the pending-commands script', async () => {
  const engine = fakeEngine();
  useFakeEngine(engine);
  try {
    const runId = newRunId('tick');
    await registerRun(TENANT_A, runId);
    const result = await runFunnelTick();
    assert.equal(result.skippedReason, undefined);
    assert.ok(result.clients?.includes('company-a'));
    assert.deepEqual(result.tick, { exit_code: 0, timed_out: false });
    assert.ok(result.pending?.some((p) => p.client_id === 'company-a' && p.status === 'ran' && p.exit_code === 0));

    const lines = await waitForLog(engine.log, 1 + (result.clients?.length ?? 0));
    assert.equal(lines[0].cwd, engine.skillFolder);
    assert.ok(lines[0].argv[0].endsWith('tick.py'), 'first child is the tick script');
    for (const client of result.clients!) {
      assert.ok(lines[0].argv.includes(client), `tick names client ${client}`);
    }
    assert.equal(lines[0].argv.filter((a) => a === '--client').length, result.clients!.length);
    for (const line of lines.slice(1)) {
      assert.equal(line.cwd, engine.skillFolder);
      assert.ok(line.argv[0].endsWith('pending.py'), 'then the pending-commands script');
      assert.equal(line.argv[1], '--client');
    }
  } finally {
    delete process.env.OPENCLAW_ROOT;
    delete process.env.F52_SCRIPT_LOG;
    fs.rmSync(engine.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// F52-A9 — the command list is one list, never more than the engine registry;
// the surfaces file carries the menu entry's show rule as one value
// ---------------------------------------------------------------------------

test('F52-A9 the command list is one list and never holds a name the engine registry lacks', async () => {
  // The engine's no-model registry (F09 over the frozen actions.json): the real pair is
  // compared when both are in the build branches; this is the test's own copy of its names.
  const ENGINE_NO_MODEL_REGISTRY = ['campaign.set_mode', 'page.change_text', 'page.undo', 'approval.ask', 'approval.act'] as const;

  assert.ok(FUNNEL_COMMANDS.length > 0);
  assert.equal(new Set(FUNNEL_COMMANDS).size, FUNNEL_COMMANDS.length, 'no repeated name');
  for (const name of FUNNEL_COMMANDS) {
    assert.ok(
      (ENGINE_NO_MODEL_REGISTRY as readonly string[]).includes(name),
      `${name} is in the engine registry (Command Center's list may be a part of it, never more)`,
    );
    assert.ok(isFunnelCommand(name));
  }
  assert.deepEqual([...FUNNEL_COMMANDS], [...ENGINE_NO_MODEL_REGISTRY], 'in phase one the list is the five no-model commands');

  // Inputs and targets line up with the frozen schema for each of the five.
  assert.equal(checkFunnelCommandInputs('campaign.set_mode', { working_mode: 'drive_it_myself' }), null);
  assert.ok(checkFunnelCommandInputs('campaign.set_mode', { working_mode: 'always' }));
  assert.deepEqual(funnelCommandTarget('campaign.set_mode', 'run-a', { working_mode: 'drive_it_myself' }), { kind: 'campaign', id: 'run-a' });
  assert.deepEqual(funnelCommandTarget('approval.act', 'run-a', { approval_id: 'approval-1' }), { kind: 'approval', id: 'approval-1' });
  assert.deepEqual(
    funnelCommandTarget('page.change_text', 'run-a', { page_key: 'solo', version: 'B', revision: 2, offset: null, old_text: 'a', new_text: 'b' }),
    { kind: 'page', id: 'run-a:solo:B' },
  );

  // A name not on the list is refused by the actions route; an engine extra is refused too.
  const runId = newRunId('commands');
  await registerRun(TENANT_A, runId);
  const before = commandQueueCount('company-a');
  for (const action of ['campaign.stop', 'page.publish', 'campaign.open_workspace']) {
    const out = await postAction(TENANT_A, runId, { action, inputs: {} });
    assert.equal(out.status, 422, `${action} is not on the list`);
    assert.equal(out.body.error, 'unsupported');
  }
  assert.equal(commandQueueCount('company-a'), before);
});

test('F52-A9 funnel-surfaces.ts carries the menu entry show rule as one value and the open path', () => {
  assert.equal(FUNNEL_APP_TURNED_ON, false);
  // F118: the open path prefix is the Funnel Studio frame page and the run rides in `campaign`.
  assert.equal(FUNNEL_OPEN_PATH_PREFIX, '/funnel-studio');
  assert.equal(funnelOpenPath('run-a'), '/funnel-studio?campaign=run-a');
  assert.equal(typeof FUNNEL_MENU_LABEL, 'string');
  assert.ok(FUNNEL_MENU_LABEL.length > 0);
  assert.equal(typeof FUNNEL_MENU_SHOW_RULE, 'string');
  assert.equal(FUNNEL_MENU_SHOW_RULE, 'where a funnel run exists');
});

// ---------------------------------------------------------------------------
// F52-A10 — the route and the exported funnel-events function give the same
// stored event, the same cards and the same answer for the same input
// ---------------------------------------------------------------------------

test('F52-A10 the events route and storeFunnelEvent give the same stored event, cards and answer for the same input', async () => {
  const runId = newRunId('same');
  await registerRun(TENANT_A, runId);
  const scope = { companyId: 'company-a', locationId: 'location-a', runId };
  const event = stepEvent(TENANT_A, runId, { event_id: `same-${runId}`, stage: 'pages', stage_state: 'working' });

  // Direct call stores the new event.
  const directNew = await storeFunnelEvent(scope, event);
  assert.equal(directNew.ok, true);
  assert.equal(directNew.status, 201);
  assert.equal(directNew.replayed, false);
  assert.deepEqual(getFunnelEvent({ companyId: 'company-a', locationId: 'location-a' }, String(event.event_id)), directNew.event);
  assert.deepEqual(listFunnelCards(runId, 'company-a'), directNew.cards);

  // The route for the SAME input answers exactly what a direct call answers for that input (a replay now).
  const routed = await postEvent(TENANT_A, runId, event);
  const directReplay = await storeFunnelEvent(scope, event);
  assert.equal(routed.status, 200);
  assert.equal(routed.status, directReplay.status);
  assert.deepEqual(routed.body, directReplay);
  assert.equal(routed.body.replayed, true);
  assert.deepEqual(routed.body.event, directNew.event);
  assert.deepEqual(routed.body.cards, directNew.cards);
  assert.equal(rowCount('funnel_events', 'event_id = ?', [String(event.event_id)]), 1, 'stored once');
  assert.equal(boardMarkerCount('company-a', String(event.event_id)), 1, 'board writer called once for the whole episode');

  // A fresh event through the route: the stored event and the cards match the answer, and a
  // direct call for it afterwards gives the same replay answer the route gives.
  const fresh = cardEvent(TENANT_A, runId, { event_id: `fresh-${runId}` });
  const freshRoute = await postEvent(TENANT_A, runId, fresh);
  assert.equal(freshRoute.status, 201);
  assert.deepEqual(freshRoute.body.event, getFunnelEvent({ companyId: 'company-a', locationId: 'location-a' }, String(fresh.event_id)));
  assert.deepEqual(freshRoute.body.cards, listFunnelCards(runId, 'company-a'));
  const freshReplayRoute = await postEvent(TENANT_A, runId, fresh);
  const freshReplayDirect = await storeFunnelEvent(scope, fresh);
  assert.equal(freshReplayRoute.status, 200);
  assert.deepEqual(freshReplayRoute.body, freshReplayDirect);
  // The route writes the event row the same way recordFunnelEvent does (nothing else stored it).
  const stored = recordFunnelEvent({ companyId: 'company-a', locationId: 'location-a' }, fresh);
  assert.equal(stored.ok, true);
  if (stored.ok) {
    assert.equal(stored.replayed, true);
    assert.deepEqual(stored.value, freshRoute.body.event);
  }
});

test('F52-A10 a direct storeFunnelEvent call refuses the same out-of-scope input the route refuses', async () => {
  const runId = newRunId('same-scope');
  await registerRun(TENANT_A, runId);
  const scope = { companyId: 'company-a', locationId: 'location-a', runId };
  const before = dbCounts();

  const wrongClient = await storeFunnelEvent(scope, stepEvent(TENANT_B, runId));
  assert.equal(wrongClient.ok, false);
  assert.equal(wrongClient.status, 403);
  assert.equal(wrongClient.error, 'scope_mismatch');
  assert.deepEqual(dbCounts(), before);
});

// ---------------------------------------------------------------------------
// Registration and reports — the remaining REA section 11 rows
// ---------------------------------------------------------------------------

test('POST /api/funnel-runs binds the run, replays the same key and conflicts on changed content or a new revision', async () => {
  const runId = newRunId('register');
  const campaign = campaignFor(TENANT_A, runId, { goal: 'Book the evening class', offer_name: 'Evening class' });
  const body = { event_id: `run:${runId}`, campaign, binding_id: 'binding-a', funnel_epic_id: 'epic-1', ad_job_id: 'job-48-1' };

  const first = await postRegister(TENANT_A, body);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const run = first.body.run as Record<string, unknown>;
  assert.equal(run.run_id, runId);
  assert.equal(run.campaign_row_id, `ufa-${runId}`);
  assert.equal(run.workspace_id, 'company-a-ws');
  assert.equal(run.binding_id, 'binding-a');
  assert.equal(run.funnel_epic_id, 'epic-1');
  assert.equal(run.ad_job_id, 'job-48-1');
  assert.equal(run.offer_revision, 1);
  assert.equal(run.goal, 'Book the evening class');
  assert.equal(run.working_mode, 'do_it_for_me');
  assert.equal(run.authority, 'box');
  assert.equal(rowCount('funnel_runs', 'company_id = ? AND run_id = ?', ['company-a', runId]), 1);

  // Same caller key + same content: that record.
  const replay = await postRegister(TENANT_A, body);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal((replay.body.run as Record<string, unknown>).campaign_row_id, `ufa-${runId}`);

  // Same key + changed content at the same revision: conflict, nothing changes.
  const conflict = await postRegister(TENANT_A, { ...body, campaign: { ...campaign, goal: 'A different goal' } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'conflict');
  assert.equal(queryOne<{ goal: string }>('SELECT goal FROM funnel_runs WHERE company_id = ? AND run_id = ?', ['company-a', runId])?.goal, 'Book the evening class');

  // A new revision of the same run tells the view of it: the projection updates.
  const revision2 = await postRegister(TENANT_A, {
    ...body,
    campaign: { ...campaign, revision: 2, goal: 'Book the evening class tonight', working_mode: 'drive_it_myself', offer_revision: 2 },
  });
  assert.equal(revision2.status, 200, JSON.stringify(revision2.body));
  assert.equal(revision2.body.updated, true);
  assert.equal((revision2.body.run as Record<string, unknown>).goal, 'Book the evening class tonight');
  assert.equal((revision2.body.run as Record<string, unknown>).working_mode, 'drive_it_myself');
  assert.equal((revision2.body.run as Record<string, unknown>).offer_revision, 2);
  assert.equal((revision2.body.run as Record<string, unknown>).campaign_row_id, `ufa-${runId}`);

  // A different caller key for the same run is a conflict (one run, one registration key).
  const otherKey = await postRegister(TENANT_A, { ...body, event_id: `run:${runId}:other` });
  assert.equal(otherKey.status, 409);

  // The flat registration shape works and replays the same way.
  const flatRun = newRunId('flat');
  const flat = await postRegister(TENANT_A, {
    run_id: flatRun, request_key: `req-${flatRun}`, location_id: 'location-a', workspace_id: 'company-a-ws',
    binding_id: 'binding-a', offer_revision: 3, goal: 'Flat goal', working_mode: 'do_it_for_me', revision: 1,
  });
  assert.equal(flat.status, 201, JSON.stringify(flat.body));
  assert.equal((flat.body.run as Record<string, unknown>).campaign_row_id, `ufa-${flatRun}`);
  const flatReplay = await postRegister(TENANT_A, {
    run_id: flatRun, request_key: `req-${flatRun}`, location_id: 'location-a', workspace_id: 'company-a-ws',
    binding_id: 'binding-a', offer_revision: 3, goal: 'Flat goal', working_mode: 'do_it_for_me', revision: 1,
  });
  assert.equal(flatReplay.status, 200);
  assert.equal(flatReplay.body.replayed, true);
  const flatConflict = await postRegister(TENANT_A, {
    run_id: flatRun, request_key: `req-${flatRun}`, location_id: 'location-a', workspace_id: 'company-a-ws',
    binding_id: 'binding-a', offer_revision: 4, goal: 'Flat goal', working_mode: 'do_it_for_me', revision: 1,
  });
  assert.equal(flatConflict.status, 409);

  // Signature rule on the engine-facing write route: enforced only when WEBHOOK_SECRET is set.
  const signedRun = newRunId('signed');
  const signedBody = { event_id: `run:${signedRun}`, campaign: campaignFor(TENANT_A, signedRun) };
  const raw = JSON.stringify(signedBody);
  process.env.WEBHOOK_SECRET = 'funnel-routes-webhook-secret';
  try {
    const unsigned = await postRegister(TENANT_A, signedBody);
    assert.equal(unsigned.status, 401);
    const wrong = await postRegister(TENANT_A, signedBody, BEARER, { signature: 'deadbeef' });
    assert.equal(wrong.status, 401);
    const good = createHmac('sha256', 'funnel-routes-webhook-secret').update(raw).digest('hex');
    const signed = await postRegister(TENANT_A, signedBody, BEARER, { signature: good });
    assert.equal(signed.status, 201, JSON.stringify(signed.body));
    assert.equal(rowCount('funnel_runs', 'company_id = ? AND run_id = ?', ['company-a', signedRun]), 1);
  } finally {
    delete process.env.WEBHOOK_SECRET;
  }
});

test("GET /api/funnel-runs/{id}/reports returns the run's receipts inside the range, without personal details", async () => {
  const tenant: Tenant = TENANT_A;
  const runId = newRunId('reports');
  await registerRun(tenant, runId);
  const scope = { companyId: 'company-a', locationId: 'location-a' };
  const base = {
    run_id: runId,
    revision: 1,
    timezone: 'America/New_York',
    channel: 'email',
    recipient_ref: 'owner-1',
    text_file: `runs/${runId}/reports/report-1.html`,
    provider_status: 'sent',
    metrics: [{ name: 'registrations', value: 42, count: 42, denominator: 700, currency: null, source: 'Convert & Flow', note: null }],
    freshness: [{ source: 'convert_and_flow', last_good_at: '2026-12-22T14:30:00Z', state: 'fresh' }],
    missing_counts: ['visits to version B: not counted'],
    corrects_report_id: null,
  };
  const one = recordReportReceipt(scope, {
    ...base,
    report_id: `report-week-${runId}`,
    period: { start: '2026-12-14T05:00:00Z', end: '2026-12-21T05:00:00Z' },
    cutoff: '2026-12-22T14:30:00Z',
    delivery_key: `dk-week-${runId}`,
  });
  assert.equal(one.ok, true);
  const two = recordReportReceipt(scope, {
    ...base,
    report_id: `report-month-${runId}`,
    revision: 2,
    provider_status: 'delivered',
    channel: 'command_center',
    period: { start: '2026-11-01T05:00:00Z', end: '2026-12-01T05:00:00Z' },
    cutoff: '2026-12-02T14:30:00Z',
    delivery_key: `dk-month-${runId}`,
    corrects_report_id: `report-week-${runId}`,
    missing_counts: [],
  });
  assert.equal(two.ok, true);

  const cookieA = await cookieFor(tenant);
  const all = await getReports(tenant, runId, { cookie: cookieA });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.run_id, runId);
  const reports = all.body.reports as Array<Record<string, unknown>>;
  assert.equal(reports.length, 2);
  assert.ok(reports.every((r) => !('recipient_ref' in r)), 'the personal recipient reference is left out');
  assert.ok(reports.every((r) => Array.isArray(r.metrics) && Array.isArray(r.freshness)));
  const receipts = all.body.receipts as Array<Record<string, unknown>>;
  assert.deepEqual(receipts.map((r) => [r.report_id, r.channel, r.provider_status]), [
    [`report-month-${runId}`, 'command_center', 'delivered'],
    [`report-week-${runId}`, 'email', 'sent'],
  ]);
  assert.deepEqual(all.body.corrections, [{ report_id: `report-month-${runId}`, corrects_report_id: `report-week-${runId}` }]);
  assert.deepEqual(all.body.gaps, [{ report_id: `report-week-${runId}`, line: 'visits to version B: not counted' }]);
  assert.ok(Array.isArray(all.body.freshness) && (all.body.freshness as unknown[]).length >= 1);

  // Range: only the week inside 14-21 December.
  const week = await getReports(tenant, runId, BEARER, '?from=2026-12-14&to=2026-12-21');
  assert.equal(week.status, 200);
  assert.equal((week.body.reports as unknown[]).length, 1);
  assert.equal(((week.body.reports as Array<Record<string, unknown>>)[0]).report_id, `report-week-${runId}`);
  assert.equal(week.body.from, '2026-12-14T00:00:00Z');
  assert.equal(week.body.to, '2026-12-21T23:59:59Z');

  // Bad bounds are refused.
  assert.equal((await getReports(tenant, runId, BEARER, '?from=not-a-date')).status, 400);
  assert.equal((await getReports(tenant, runId, BEARER, '?from=2026-12-21&to=2026-12-14')).status, 400);

  // Another company's run answers 404.
  assert.equal((await getReports(TENANT_B, runId, BEARER)).status, 404);
});

test('read route full view carries the campaign projections and rejects an unknown view', async () => {
  const runId = newRunId('full');
  await registerRun(TENANT_A, runId, { campaign: { goal: 'Full view goal', working_mode: 'drive_it_myself' } });
  const cookieA = await cookieFor(TENANT_A);

  const full = await getRun(TENANT_A, runId, { cookie: cookieA });
  assert.equal(full.status, 200);
  assert.equal(full.body.goal, 'Full view goal');
  assert.equal(full.body.working_mode, 'drive_it_myself');
  assert.equal(full.body.mode, 'drive_it_myself');
  assert.equal(full.body.workspace_id, 'company-a-ws');
  assert.equal(full.body.binding_id, 'binding-a');
  assert.deepEqual(full.body.cards, []);
  assert.ok(Array.isArray(full.body.figures));
  assert.equal(full.body.routing, null);
  assert.ok(Array.isArray(full.body.alerts));
  assert.deepEqual(clientLedger({ companyId: 'company-a', locationId: 'location-a' }, runId), full.body.figures);

  // ?view=full gives the same full body to the bearer; ?view=run_view gives the five-key shape.
  const bearerFull = await getRun(TENANT_A, runId, BEARER, '?view=full');
  assert.equal(bearerFull.status, 200);
  assert.equal(bearerFull.body.goal, 'Full view goal');
  const bearerShape = await getRun(TENANT_A, runId, BEARER, '?view=run_view');
  assert.deepEqual(Object.keys(bearerShape.body).sort(), RUN_VIEW_KEYS);
  const ownerShape = await getRun(TENANT_A, runId, { cookie: cookieA }, '?view=run_view');
  assert.deepEqual(Object.keys(ownerShape.body).sort(), RUN_VIEW_KEYS);
  assert.equal((await getRun(TENANT_A, runId, BEARER, '?view=everything')).status, 400);
  assert.equal((await getRun(TENANT_A, runId, BEARER, '?view=everything')).body.error, 'invalid_input');
});



