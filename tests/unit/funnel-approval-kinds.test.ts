/**
 * F53a — the Command Center half of the approval bridge.
 *
 * The three funnel approval kinds (traffic_routing, paid_launch, report_delivery)
 * join REQUEST_KINDS, APPROVAL_KINDS, the shared contract fixture and the CHECK on
 * the two approval tables (widened by F51's migration approval_kinds_funnel_three).
 * These tests drive the REAL route handlers and decision functions against an
 * isolated DB and hold the Command Center half of each F53 row. The other half —
 * the helper's contract.json bytes, the publish bridge, the engine approvals
 * adapter and its stand-in (F53-A8) — is F53b and lives in the onboarding repo.
 *
 * Rows held here:
 *   F53-A1  the seven frozen approval kinds translate both ways through the doors
 *   F53-A2  the agent bearer can ask and read, never decide or impersonate an owner
 *   F53-A3  no spend under a routing policy: no cap, distinct kind, distinct scope
 *   F53-A4  revoked and superseded approvals fail; an expired request fails
 *   F53-A5  REQUEST_KINDS, APPROVAL_KINDS, the fixture and its pinned SHA agree
 *   F53-A6  a request decided in one place gets the first decision back from the other
 *   F53-A7  the approval a blocked stage waits for is the same one record, decided once
 */
import './_isolated-db';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

const HOST = 'cc.f53.test';
const TENANT = 'tenant-f53';
const OWNER = 'owner@client.test';
const TOKEN = 'agent-token-for-f53-test';
const OWNER_CHAT = '555001234';
const BOT_ID = 8323980632;
const LOCATION = 'loc_F53A';

/** The engine's frozen approval_kind enum (86-ultimate-funnel-ai/ufa/core/contracts/schemas/shapes.json). */
const FROZEN_APPROVAL_KINDS = [
  'plan_build', 'paid_asset_budget', 'publish', 'automation_write',
  'traffic_routing', 'paid_launch', 'report_delivery',
] as const;
type FrozenKind = (typeof FROZEN_APPROVAL_KINDS)[number];

/** What each frozen kind asks for (the F03 authority work): the action and the object it is bound to. */
const KIND_WORK: Record<FrozenKind, { action: string; objectKey: string }> = {
  plan_build: { action: 'page_set.build', objectKey: 'run-f53:class' },
  paid_asset_budget: { action: 'picture.make', objectKey: 'creative-f53-1' },
  publish: { action: 'page.publish', objectKey: 'run-f53:solo:A' },
  automation_write: { action: 'records.write', objectKey: 'run-f53:audience' },
  traffic_routing: { action: 'split.start', objectKey: 'experiment-f53-1' },
  paid_launch: { action: 'ads.launch', objectKey: 'ad-set-f53-1' },
  report_delivery: { action: 'report.send', objectKey: 'report-f53-1' },
};

const FIXTURE_PATH = path.join(__dirname, '..', 'fixtures', 'owner-approval-contract.json');
const FIXTURE_RAW = fs.readFileSync(FIXTURE_PATH);
const FIXTURE = JSON.parse(FIXTURE_RAW.toString('utf8')) as { decisions: string[]; kinds: string[] };
/** The pin dec6-f3-contract.test.ts holds, read from its own SHA line so the two cannot drift. */
const PINNED_SHA = /CONTRACT_SHA256 = '([0-9a-f]{64})'/.exec(
  fs.readFileSync(path.join(__dirname, 'dec6-f3-contract.test.ts'), 'utf8'),
)?.[1] ?? '';
const SHA256_RE = /^[0-9a-f]{64}$/;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f53-state-'));
const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f53-agents-'));
let msgSeq = 9000;
let keySeq = 0;
let dbHandle: Database.Database | null = null;
const db = (): Database.Database => {
  if (!dbHandle) throw new Error('the isolated DB is not open yet');
  return dbHandle;
};

function openState() {
  return new Database(path.join(stateDir, 'openclaw.sqlite'));
}

function seedStore() {
  const state = openState();
  state.exec(`CREATE TABLE IF NOT EXISTS plugin_state_entries (
    plugin_id TEXT NOT NULL, namespace TEXT NOT NULL, entry_key TEXT NOT NULL, value_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (plugin_id, namespace, entry_key)) STRICT`);
  state.close();
}

/** One Telegram message exactly as the gateway's telegram.message-cache stores it; returns its id. */
function cacheMessage(m: { text: string; chat?: string; from?: number; isBot?: boolean }): string {
  const id = ++msgSeq;
  const chat = m.chat ?? OWNER_CHAT;
  const from = m.from ?? Number(chat);
  const atMs = Date.now() + 2000;
  const value = {
    version: 1,
    sourceMessage: {
      message_id: id, from: { id: from, is_bot: m.isBot ?? false, first_name: 'X' }, chat: { id: Number(chat) },
      date: Math.floor(atMs / 1000), text: m.text,
    },
    botUserId: BOT_ID, historyEligible: true,
  };
  const state = openState();
  state.prepare('INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at) VALUES (?,?,?,?,?)')
    .run('telegram', 'telegram.message-cache', `57ad8c4952559d1f2c03854b:default:${chat}:${id}`, JSON.stringify(value), atMs);
  state.close();
  return String(id);
}

function req(url: string, init: { bearer?: string; cookie?: string; method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { host: HOST, 'content-type': 'application/json' };
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  if (init.cookie) headers.cookie = init.cookie;
  return new NextRequest(`http://${HOST}${url}`, {
    method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/** A fresh plan hash for one request, so replay detection never merges two tests. */
function freshPlan(label: string): string {
  return crypto.createHash('sha256').update(`f53:${label}:${++keySeq}`).digest('hex');
}

function bodyFor(kind: FrozenKind, over: Record<string, unknown> = {}) {
  const work = KIND_WORK[kind];
  return {
    kind, location_id: LOCATION, action: work.action, object_key: `${work.objectKey}:${++keySeq}`,
    plan_sha256: freshPlan(kind), title: `Approval for ${kind}`, summary: `Owner approval of kind ${kind}.`,
    requested_by: 'agent',
    ...(kind === 'paid_asset_budget' ? { cap_minor: 2500, currency: 'USD' } : {}),
    ...over,
  };
}

async function register(body: Record<string, unknown>, bearer: string | undefined = TOKEN) {
  const { POST } = await import('../../src/app/api/approval-requests/route');
  const res = await POST(req('/api/approval-requests', { method: 'POST', bearer, body }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function getRequest(id: string, auth: { bearer?: string; cookie?: string } = { bearer: TOKEN }) {
  const { GET } = await import('../../src/app/api/approval-requests/[requestId]/route');
  const res = await GET(req(`/api/approval-requests/${id}`, auth), { params: Promise.resolve({ requestId: id }) } as never);
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function getApproval(id: string, auth: { bearer?: string; cookie?: string } = { bearer: TOKEN }) {
  const { GET } = await import('../../src/app/api/launch-approvals/[approvalId]/route');
  const res = await GET(req(`/api/launch-approvals/${id}`, auth), { params: Promise.resolve({ approvalId: id }) } as never);
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function chat(id: string, body: Record<string, unknown>) {
  const { POST } = await import('../../src/app/api/approval-requests/[requestId]/chat-decision/route');
  const res = await POST(
    req(`/api/approval-requests/${id}/chat-decision`, { method: 'POST', bearer: TOKEN, body }),
    { params: Promise.resolve({ requestId: id }) } as never,
  );
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

type Ctx = import('../../src/lib/auth/tenant-context').TenantContext;
let agentContext: Ctx;
let ownerContext: Ctx;
let ownerCookie = '';
let decideApprovalOnPage: (ctx: Ctx, requestId: string, input: unknown) => { status: number; payload: Record<string, unknown> };

async function sessionContext(subject: string): Promise<{ ctx: Ctx; cookie: string }> {
  const { signTenantGrant, resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  const jwt = await signTenantGrant({
    purpose: 'session', tenantId: TENANT, companyId: 'default', subject, host: HOST,
    installationId: 'install-f53', exp: Date.now() / 1000 + 3600, nonce: 'n-' + subject,
  });
  const cookie = `mc_tenant_session=${jwt}`;
  return { ctx: await resolveTenantContext(req('/x', { cookie })), cookie };
}

const approvalCount = () => (db().prepare('SELECT COUNT(*) AS n FROM launch_approvals').get() as { n: number }).n;
const requestRow = (id: string) => db().prepare('SELECT status, approval_id FROM approval_requests WHERE request_id = ?').get(id) as { status: string; approval_id: string | null };

/** Mirrors safety_gate.py `_require_approval` field by field; returns the mismatched names. */
function gateMismatches(
  rec: Record<string, unknown>,
  want: { kind: string; location_id: string; action: string; object_key: string; plan_sha256: string },
): string[] {
  const needed = ['kind', 'location_id', 'action', 'object_key', 'plan_sha256', 'approver', 'expires_at', 'revoked', 'verification_class'];
  if (needed.some((k) => !(k in rec))) return ['malformed'];
  const bad: string[] = [];
  if (rec.kind !== want.kind) bad.push('kind');
  if (rec.location_id !== want.location_id) bad.push('location_id');
  if (rec.action !== want.action) bad.push('action');
  if (rec.object_key !== want.object_key) bad.push('object_key');
  if (rec.plan_sha256 !== want.plan_sha256) bad.push('plan_sha256');
  if (typeof rec.approver !== 'string' || !rec.approver.trim()) bad.push('approver');
  if (rec.revoked !== false) bad.push('revoked');
  if (rec.verification_class !== 'authenticated_platform_record') bad.push('verification_class');
  if (!(Date.parse(String(rec.expires_at)) > Date.now())) bad.push('expires_at');
  return bad;
}

test.before(async () => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: TENANT, companyId: 'default', kind: 'self', installationId: 'install-f53', subjects: [OWNER] },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'f53-test-session-secret';
  process.env.MC_API_TOKEN = TOKEN;
  process.env.OPENCLAW_OWNER_CHAT_ID = OWNER_CHAT;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_AGENTS_DIR = agentsDir;
  seedStore();
  dbHandle = (await import('../../src/lib/db')).getDb();
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  agentContext = await resolveTenantContext(req('/x', { bearer: TOKEN }));
  const owner = await sessionContext(OWNER);
  ownerContext = owner.ctx;
  ownerCookie = owner.cookie;
  decideApprovalOnPage = (await import('../../src/lib/approval-requests')).decideApprovalRequest;
});

/** Register a pending request of `kind` and return its body and the created record. */
async function pending(kind: FrozenKind, over: Record<string, unknown> = {}) {
  const body = bodyFor(kind, over);
  const made = await register(body);
  assert.equal(made.status, 201, `${kind} refused: ${JSON.stringify(made.json)}`);
  return { body, made: made.json };
}

function approveOnPage(id: string) {
  return decideApprovalOnPage(ownerContext, id, { decision: 'approve' });
}

// ─────────────────────────────────────────────────────────────────────────────
// F53-A1 — read and permission translation in both directions
// ─────────────────────────────────────────────────────────────────────────────

test('F53-A1: each frozen approval kind translates both ways through the request and gate doors', async () => {
  for (const kind of FROZEN_APPROVAL_KINDS) {
    const { body, made } = await pending(kind);
    assert.equal(made.status, 'pending');
    assert.equal(made.kind, kind, 'the request door keeps the engine kind');
    assert.equal(made.path, `/approvals/${made.request_id}`);
    assert.deepEqual(made.approve_by, ['command_center', 'telegram', 'chat_app']);
    assert.equal(made.short_code, made.request_id.slice(0, 6));

    const readPending = await getRequest(made.request_id);
    assert.equal(readPending.status, 200);
    assert.equal(readPending.json.kind, kind);
    assert.equal(readPending.json.status, 'pending');
    assert.equal(readPending.json.approval_id, null);

    const decided = approveOnPage(made.request_id);
    assert.equal(decided.status, 200, `${kind} approve refused: ${JSON.stringify(decided.payload)}`);
    const approvalId = String(decided.payload.approval_id);
    assert.match(approvalId, /^[a-f0-9-]{36}$/);

    // Command Center -> helper: the request reads back approved with the minted id.
    const readApproved = await getRequest(made.request_id);
    assert.equal(readApproved.json.status, 'approved');
    assert.equal(readApproved.json.approval_id, approvalId);
    assert.equal(readApproved.json.kind, kind);

    // Command Center -> gate: the stored record is translated back into the checked fields.
    const rec = await getApproval(approvalId);
    assert.equal(rec.status, 200);
    const want = { kind, location_id: LOCATION, action: body.action, object_key: body.object_key, plan_sha256: body.plan_sha256 };
    assert.deepEqual(gateMismatches(rec.json, want), [], `${kind} gate fields did not round-trip`);
    assert.equal(rec.json.request_id, made.request_id);
    assert.equal(rec.json.approver, OWNER);
    assert.equal(rec.json.plan_hash, `sha256:${body.plan_sha256}`);
    assert.deepEqual(JSON.parse(rec.json.scope), { location_id: LOCATION, action: body.action, object_key: body.object_key });
    assert.equal(rec.json.revoked, false);
    assert.equal(rec.json.active, true);
    if (kind === 'paid_asset_budget') {
      assert.equal(rec.json.cap_minor, 2500);
      assert.equal(rec.json.currency, 'USD');
    } else {
      assert.equal(rec.json.cap_minor, null);
      assert.equal(rec.json.currency, null);
    }
    // The owner may read the same record through the same door.
    assert.equal((await getApproval(approvalId, { cookie: ownerCookie })).status, 200);
  }
});

test('F53-A1: the engine funnel approval projection accepts every frozen kind and keeps it', async () => {
  const { FUNNEL_APPROVAL_KINDS, recordFunnelApproval, getFunnelApproval } = await import('../../src/lib/funnel-runs');
  assert.deepEqual([...FUNNEL_APPROVAL_KINDS], [...FROZEN_APPROVAL_KINDS], 'the funnel projection carries the seven frozen kinds in order');
  const scope = { companyId: 'company-f53', locationId: 'location-f53' };
  for (const kind of FROZEN_APPROVAL_KINDS) {
    const approval = {
      approval_id: `approval-f53-${kind}`, client_id: scope.companyId, location_id: scope.locationId, run_id: 'run-f53',
      request: {
        kind, action: KIND_WORK[kind].action, object: { kind: 'page', id: `run-f53:${kind}`, revision: 1 },
        plan: `Do the ${kind} step.`, audience: 'solo audience',
        amount: kind === 'paid_asset_budget' || kind === 'paid_launch' ? { amount_minor: 5000, currency: 'USD' } : null,
        expires_at: '2027-01-01T00:00:00Z', undo: 'Switch it back.',
      },
      status: 'pending', decided_by: null, decided_at: null, decided_in: null,
    };
    const stored = recordFunnelApproval(scope, approval);
    assert.equal(stored.ok, true, JSON.stringify(stored));
    assert.deepEqual(getFunnelApproval(scope, approval.approval_id), approval);
  }
  const bad = recordFunnelApproval(scope, { approval_id: 'approval-f53-bad', client_id: scope.companyId, location_id: scope.locationId, run_id: 'run-f53', request: { kind: 'not_a_kind' }, status: 'pending' });
  assert.equal(bad.ok, false);
});

test('F53-A1: both owner identities translate to the approver, and another tenant reads nothing', async () => {
  const { ownerSubjectForChatId } = await import('../../src/lib/auth/owner-login');
  // The owner-login session carries invited-owner:<sha256(owner chat)>: it is this owner only while it matches.
  const ownSubject = ownerSubjectForChatId(OWNER_CHAT);
  const own = await sessionContext(ownSubject);
  const { made } = await pending('report_delivery');
  const decided = decideApprovalOnPage(own.ctx, made.request_id, { decision: 'approve' });
  assert.equal(decided.status, 200, JSON.stringify(decided.payload));
  const rec = await getApproval(String(decided.payload.approval_id));
  assert.equal(rec.json.approver, ownSubject, 'the owner-login hash translates to the approver identity');

  // A stale owner-login hash for another chat is not this owner and cannot decide.
  const stale = await sessionContext(ownerSubjectForChatId('9990009999'));
  const other = await pending('report_delivery');
  assert.equal(decideApprovalOnPage(stale.ctx, other.made.request_id, { decision: 'approve' }).status, 403);
  assert.equal(requestRow(other.made.request_id).status, 'pending');

  // Read permission is tenant-scoped in both reads: another tenant's id finds nothing.
  const { getLaunchApproval } = await import('../../src/lib/launch-approvals');
  const { getApprovalRequest } = await import('../../src/lib/approval-requests');
  assert.equal(getLaunchApproval('tenant-other', String(decided.payload.approval_id)).status, 404);
  assert.equal(getApprovalRequest('tenant-other', made.request_id).status, 404);
});

// ─────────────────────────────────────────────────────────────────────────────
// F53-A2 — the agent cannot impersonate an approver
// ─────────────────────────────────────────────────────────────────────────────

test('F53-A2: the agent bearer can register and read but can never decide or mint', async () => {
  assert.equal(agentContext.subject, 'operator:api');
  const { made } = await pending('paid_launch');
  const { decideApprovalRequest } = await import('../../src/lib/approval-requests');
  const before = approvalCount();

  // The agent's own context is refused at the page decision function.
  const agentDecision = decideApprovalRequest(agentContext, made.request_id, { decision: 'approve' });
  assert.equal(agentDecision.status, 403);
  assert.equal(agentDecision.payload.error, 'client_identity_required');
  assert.equal(approvalCount(), before);
  assert.equal(requestRow(made.request_id).status, 'pending');

  // A signed-in stranger (valid session, not the tenant's registered owner) is refused too.
  const stranger = await sessionContext('mallory@evil.test');
  const strangerDecision = decideApprovalRequest(stranger.ctx, made.request_id, { decision: 'approve' });
  assert.equal(strangerDecision.status, 403);
  assert.equal(strangerDecision.payload.error, 'client_identity_required');
  assert.equal(approvalCount(), before);

  // The agent cannot write a yes into the request it registers: owner-only fields are refused.
  for (const field of ['status', 'approval_id', 'approver', 'verification_class', 'decided_by']) {
    const forged = await register(bodyFor('paid_launch', { [field]: field === 'status' ? 'approved' : OWNER }));
    assert.equal(forged.status, 403, `${field}: ${JSON.stringify(forged.json)}`);
    assert.equal(forged.json.error, 'server_owned_field');
  }
  assert.equal(approvalCount(), before);

  // Chat relay: the agent's claim alone is not an owner message.
  const fakeRef = await chat(made.request_id, { decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:424242` });
  assert.equal(fakeRef.status, 403);
  assert.equal(fakeRef.json.error, 'message_not_found');
  const botMessage = cacheMessage({ text: `approve ${made.short_code}`, from: BOT_ID, isBot: true });
  const botRelay = await chat(made.request_id, { decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:${botMessage}` });
  assert.equal(botRelay.status, 403);
  assert.equal(approvalCount(), before);
  assert.equal(requestRow(made.request_id).status, 'pending');

  // The old launch-approvals mint door refuses the agent bearer even with a perfect reply.
  const { POST } = await import('../../src/app/api/launch-approvals/route');
  const mint = await POST(req('/api/launch-approvals', {
    method: 'POST', bearer: TOKEN,
    body: { kind: 'paid_launch', plan_hash: `sha256:${made.plan_sha256}`, scope: 'ads launch', source_message: { ref: 'agent-m', sender: OWNER, text: `APPROVE ${String(made.plan_sha256).slice(0, 8)}` } },
  }));
  assert.equal(mint.status, 403);
  assert.equal(approvalCount(), before);

  // The owner decides: the approver on the record is the verified owner, never the agent.
  const ownerDecision = approveOnPage(made.request_id);
  assert.equal(ownerDecision.status, 200);
  const rec = await getApproval(String(ownerDecision.payload.approval_id));
  assert.equal(rec.json.approver, OWNER);
  assert.equal(rec.json.client_identity_ref, OWNER);
  assert.notEqual(rec.json.approver, 'operator:api');
});

// ─────────────────────────────────────────────────────────────────────────────
// F53-A3 — no spend under a routing policy
// ─────────────────────────────────────────────────────────────────────────────

test('F53-A3: a routing approval carries no cap and never satisfies a spend check', async () => {
  // A cap belongs to paid_asset_budget only: a routing or delivery request with one is refused.
  for (const kind of ['traffic_routing', 'report_delivery'] as const) {
    const withCap = bodyFor(kind, { cap_minor: 2500, currency: 'USD' });
    const res = await register(withCap);
    assert.equal(res.status, 400, `${kind} with a cap: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.error, 'cap_not_allowed');
  }

  const routing = await pending('traffic_routing');
  const routingDecision = approveOnPage(routing.made.request_id);
  assert.equal(routingDecision.status, 200);
  const routingRecord = await getApproval(String(routingDecision.payload.approval_id));
  assert.equal(routingRecord.json.kind, 'traffic_routing');
  assert.equal(routingRecord.json.cap_minor, null);
  assert.equal(routingRecord.json.currency, null);

  // The routing yes passes its own check; a spend check against it fails on kind (and action/object).
  const routingWant = { kind: 'traffic_routing', location_id: LOCATION, action: routing.body.action, object_key: routing.body.object_key, plan_sha256: routing.body.plan_sha256 };
  assert.deepEqual(gateMismatches(routingRecord.json, routingWant), []);
  assert.ok(gateMismatches(routingRecord.json, { ...routingWant, kind: 'paid_launch' }).includes('kind'), 'a routing approval cannot cover a paid launch');
  assert.ok(gateMismatches(routingRecord.json, { ...routingWant, kind: 'paid_asset_budget' }).includes('kind'), 'a routing approval cannot cover a picture budget');

  // A real paid_launch approval is its own kind and its own scope: the routing yes does not cover it.
  const launch = await pending('paid_launch');
  const launchDecision = approveOnPage(launch.made.request_id);
  assert.equal(launchDecision.status, 200);
  const launchRecord = await getApproval(String(launchDecision.payload.approval_id));
  assert.equal(launchRecord.json.kind, 'paid_launch');
  const launchWant = { kind: 'paid_launch', location_id: LOCATION, action: launch.body.action, object_key: launch.body.object_key, plan_sha256: launch.body.plan_sha256 };
  assert.deepEqual(gateMismatches(launchRecord.json, launchWant), []);
  const crossed = gateMismatches(launchRecord.json, { ...launchWant, kind: 'traffic_routing', action: routing.body.action, object_key: routing.body.object_key });
  assert.deepEqual(crossed.sort(), ['action', 'kind', 'object_key'].sort(), 'kinds and action scopes stay distinct');
  assert.equal(routing.body.action, 'split.start');
  assert.equal(launch.body.action, 'ads.launch');

  // The funnel projection keeps the two kinds distinct too.
  const { recordFunnelApproval, getFunnelApproval } = await import('../../src/lib/funnel-runs');
  const scope = { companyId: 'company-f53', locationId: 'location-f53' };
  const asRouting = recordFunnelApproval(scope, {
    approval_id: 'approval-f53-route-only', client_id: scope.companyId, location_id: scope.locationId, run_id: 'run-f53',
    request: { kind: 'traffic_routing', action: 'split.start', object: { kind: 'experiment', id: 'exp-1', revision: 1 }, plan: 'Send half to B.', audience: 'solo', amount: null, expires_at: '2027-01-01T00:00:00Z', undo: 'Back to A.' },
    status: 'pending', decided_by: null, decided_at: null, decided_in: null,
  });
  assert.equal(asRouting.ok, true);
  assert.equal(getFunnelApproval(scope, 'approval-f53-route-only')?.request.kind, 'traffic_routing');
});

// ─────────────────────────────────────────────────────────────────────────────
// F53-A4 — revoked and superseded requests fail
// ─────────────────────────────────────────────────────────────────────────────

test('F53-A4: a revoked launch approval fails the gate read and cannot be undone or deleted', async () => {
  const { body, made } = await pending('report_delivery');
  const decision = approveOnPage(made.request_id);
  assert.equal(decision.status, 200);
  const approvalId = String(decision.payload.approval_id);
  const want = { kind: 'report_delivery', location_id: LOCATION, action: body.action, object_key: body.object_key, plan_sha256: body.plan_sha256 };
  assert.deepEqual(gateMismatches((await getApproval(approvalId)).json, want), []);

  db().prepare('UPDATE launch_approvals SET revoked = 1 WHERE approval_id = ?').run(approvalId);
  const revoked = await getApproval(approvalId);
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.revoked, true);
  assert.equal(revoked.json.active, false);
  assert.ok(gateMismatches(revoked.json, want).includes('revoked'), 'a revoked approval fails the gate');

  // The revoke is one way: the table refuses to undo it or edit any other field, and never deletes.
  assert.throws(() => db().prepare('UPDATE launch_approvals SET revoked = 0 WHERE approval_id = ?').run(approvalId), /immutable except revoke/);
  assert.throws(() => db().prepare("UPDATE launch_approvals SET scope = '{}' WHERE approval_id = ?").run(approvalId), /immutable except revoke/);
  assert.throws(() => db().prepare('DELETE FROM launch_approvals WHERE approval_id = ?').run(approvalId), /never deleted/);
});

test('F53-A4: an expired request fails to decide and reads as expired', async () => {
  const { made } = await pending('traffic_routing');
  db().prepare('UPDATE approval_requests SET expires_at = ? WHERE request_id = ?').run('2020-01-01T00:00:00.000Z', made.request_id);
  const before = approvalCount();
  const { decideApprovalRequest } = await import('../../src/lib/approval-requests');
  const out = decideApprovalRequest(ownerContext, made.request_id, { decision: 'approve' });
  assert.equal(out.status, 409);
  assert.equal(out.payload.error, 'request_expired');
  assert.equal(approvalCount(), before);
  const read = await getRequest(made.request_id);
  assert.equal(read.json.status, 'expired');
  assert.equal(read.json.approval_id, null);
});

test('F53-A4: superseded and revoked funnel approvals stay put and fail an approved-only check', async () => {
  const { FUNNEL_APPROVAL_STATUSES, recordFunnelApproval, getFunnelApproval } = await import('../../src/lib/funnel-runs');
  assert.ok(FUNNEL_APPROVAL_STATUSES.includes('revoked'));
  assert.ok(FUNNEL_APPROVAL_STATUSES.includes('superseded'));
  const scope = { companyId: 'company-f53-a4', locationId: 'location-f53-a4' };
  const base = {
    approval_id: 'approval-f53-super-1', client_id: scope.companyId, location_id: scope.locationId, run_id: 'run-f53',
    request: { kind: 'publish', action: 'page.publish', object: { kind: 'page', id: 'run-f53:solo:A', revision: 1 }, plan: 'Publish version A.', audience: 'solo', amount: null, expires_at: '2027-01-01T00:00:00Z', undo: 'Put the page back to a draft.' },
    status: 'pending', decided_by: null, decided_at: null, decided_in: null,
  };
  assert.equal(recordFunnelApproval(scope, base).ok, true);
  const superseded = { ...base, status: 'superseded', decided_by: { kind: 'owner', id: 'owner-1' }, decided_at: '2026-12-22T15:00:00Z', decided_in: 'command_center' };
  assert.equal(recordFunnelApproval(scope, superseded).ok, true);
  assert.equal(getFunnelApproval(scope, base.approval_id)?.status, 'superseded');
  // A late replay of the pending state cannot move it back.
  const late = recordFunnelApproval(scope, base);
  assert.equal(late.ok, true);
  if (late.ok) assert.equal(late.replayed, true);
  const afterLate = getFunnelApproval(scope, base.approval_id)!;
  assert.equal(afterLate.status, 'superseded');
  assert.notEqual(afterLate.status, 'approved');

  const revokedBase = { ...base, approval_id: 'approval-f53-revoked-1' };
  assert.equal(recordFunnelApproval(scope, revokedBase).ok, true);
  const revokedApproval = { ...revokedBase, status: 'revoked', decided_by: { kind: 'owner', id: 'owner-1' }, decided_at: '2026-12-22T15:05:00Z', decided_in: 'command_center' };
  assert.equal(recordFunnelApproval(scope, revokedApproval).ok, true);
  const lateChange = recordFunnelApproval(scope, { ...revokedBase, status: 'changes_requested' });
  assert.equal(lateChange.ok, true);
  if (lateChange.ok) assert.equal(lateChange.replayed, true);
  assert.equal(getFunnelApproval(scope, revokedBase.approval_id)?.status, 'revoked');
  assert.equal(recordFunnelApproval(scope, { ...revokedBase, approval_id: 'approval-f53-bogus-status', status: 'maybe' }).ok, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// F53-A5 — both kind lists, the fixture and its pinned SHA agree
// ─────────────────────────────────────────────────────────────────────────────

test('F53-A5: REQUEST_KINDS, APPROVAL_KINDS, the fixture and its pinned SHA agree', async () => {
  const { REQUEST_KINDS } = await import('../../src/lib/approval-requests');
  const { APPROVAL_KINDS } = await import('../../src/lib/launch-approvals');
  const digest = crypto.createHash('sha256').update(FIXTURE_RAW).digest('hex');
  assert.equal(digest, PINNED_SHA, 'the fixture bytes no longer match the SHA dec6-f3-contract.test.ts pins');
  assert.match(PINNED_SHA, SHA256_RE);
  assert.deepEqual([...REQUEST_KINDS].sort(), [...FIXTURE.kinds].sort());
  assert.deepEqual([...APPROVAL_KINDS].sort(), [...FIXTURE.kinds].sort());
  assert.deepEqual([...REQUEST_KINDS].sort(), [...APPROVAL_KINDS].sort());
  assert.equal(new Set(FIXTURE.kinds).size, FIXTURE.kinds.length, 'the shared kind list has no repeats');
  for (const kind of ['traffic_routing', 'paid_launch', 'report_delivery']) {
    assert.ok(FIXTURE.kinds.includes(kind), `fixture is missing ${kind}`);
    assert.ok((REQUEST_KINDS as readonly string[]).includes(kind), `REQUEST_KINDS is missing ${kind}`);
    assert.ok((APPROVAL_KINDS as readonly string[]).includes(kind), `APPROVAL_KINDS is missing ${kind}`);
  }
  for (const kind of FROZEN_APPROVAL_KINDS) {
    assert.ok((REQUEST_KINDS as readonly string[]).includes(kind), `REQUEST_KINDS lacks the frozen kind ${kind}`);
    assert.ok((APPROVAL_KINDS as readonly string[]).includes(kind), `APPROVAL_KINDS lacks the frozen kind ${kind}`);
  }
  assert.deepEqual(FIXTURE.decisions, ['approve', 'changes']);
});

test('F53-A5: migrations approval_kinds_funnel_three and approval_kinds_copy widen both table CHECKs to every kind', async () => {
  const { migrations } = await import('../../src/lib/db/migrations');
  const { REQUEST_KINDS } = await import('../../src/lib/approval-requests');
  const memory = new Database(':memory:');
  for (const id of ['177', '179', '181']) migrations.find((m) => m.id === id)!.up(memory);
  const nine = migrations.find((m) => m.name === 'approval_kinds_helper_nine');
  const three = migrations.find((m) => m.name === 'approval_kinds_funnel_three');
  assert.ok(nine && three, 'this suite assumes both approval kind migrations exist');
  nine!.up(memory);
  const beforeSql = (memory.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'").get() as { sql: string }).sql;
  assert.ok(!beforeSql.includes("'traffic_routing'"), 'a database at the nine-kind migration must not know the funnel three yet');
  three!.up(memory);
  assert.doesNotThrow(() => three!.up(memory), 'a re-run must be a no-op');
  assert.doesNotThrow(() => nine!.up(memory), 're-running the earlier widening is a no-op');
  migrations.find((m) => m.name === 'approval_kinds_copy')!.up(memory);
  for (const table of ['approval_requests', 'launch_approvals']) {
    const sql = (memory.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string }).sql;
    for (const kind of FIXTURE.kinds) assert.ok(sql.includes(`'${kind}'`), `${table} CHECK lacks ${kind}`);
  }
  FIXTURE.kinds.forEach((kind, i) => {
    assert.doesNotThrow(() => memory.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key,
      plan_sha256, title, summary, requested_by, expires_at, created_at)
      VALUES (?, 'tenant-f53', ?, 'loc', 'act', 'obj', ?, 'T', 'S', 'agent', '2099-01-01', '2026-01-01')`)
      .run(`f53-req-${i}`, kind, 'a'.repeat(64)), `approval_requests refused ${kind}`);
    assert.doesNotThrow(() => memory.prepare(`INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind, plan_hash, scope,
      expires_at, source_message_ref, created_at)
      VALUES (?, 'tenant-f53', 'owner@client.test', ?, ?, '{}', '2099-01-01', ?, '2026-01-01')`)
      .run(`f53-appr-${i}`, kind, `sha256:${'a'.repeat(64)}`, `f53-msg-${i}`), `launch_approvals refused ${kind}`);
  });
  assert.throws(() => memory.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key,
    plan_sha256, title, summary, requested_by, expires_at, created_at)
    VALUES ('bad','tenant-f53','bogus','loc','act','obj',?,'T','S','agent','2099-01-01','2026-01-01')`).run('a'.repeat(64)), /CHECK constraint/);
  // The no-delete and revoke-only guards survive the widening.
  assert.throws(() => memory.prepare("DELETE FROM launch_approvals WHERE approval_id = 'f53-appr-0'").run(), /never deleted/);
  assert.throws(() => memory.prepare("UPDATE launch_approvals SET scope = '{\"x\":1}' WHERE approval_id = 'f53-appr-0'").run(), /immutable except revoke/);
  memory.close();
  // Every kind in the shared fixture is a kind Command Center can register.
  for (const kind of REQUEST_KINDS) assert.ok(FIXTURE.kinds.includes(kind), `${kind} is not in the shared fixture`);
});

// ─────────────────────────────────────────────────────────────────────────────
// F53-A6 — decided in one place, decided never again from the other
// ─────────────────────────────────────────────────────────────────────────────

test('F53-A6: page first, chat second returns the first decision and mints nothing again', async () => {
  const { made } = await pending('paid_launch');
  const page = approveOnPage(made.request_id);
  assert.equal(page.status, 200);
  const approvalId = String(page.payload.approval_id);
  const before = approvalCount();

  const mid = cacheMessage({ text: `approve ${made.short_code}` });
  const chatAgain = await chat(made.request_id, { decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:${mid}` });
  assert.equal(chatAgain.status, 200, JSON.stringify(chatAgain.json));
  assert.equal(chatAgain.json.status, 'approved');
  assert.equal(chatAgain.json.approval_id, approvalId, 'the second place gets the first decision back');
  assert.equal(chatAgain.json.replayed, true);
  assert.equal(approvalCount(), before, 'nothing is minted twice');
  assert.equal(requestRow(made.request_id).approval_id, approvalId);

  // A second page approve is the same one decision too.
  const again = approveOnPage(made.request_id);
  assert.equal(again.status, 200);
  assert.equal(again.payload.approval_id, approvalId);
  assert.equal(again.payload.replayed, true);
  assert.equal(approvalCount(), before);

  // A change request cannot reopen the approved request from the page door.
  const { decideApprovalRequest } = await import('../../src/lib/approval-requests');
  const reopen = decideApprovalRequest(ownerContext, made.request_id, { decision: 'request_changes', note: 'later' });
  assert.equal(reopen.status, 409);
  assert.equal(reopen.payload.error, 'request_not_pending');
  assert.equal(requestRow(made.request_id).status, 'approved');
});

test('F53-A6: chat first, page second returns the first decision and mints nothing again', async () => {
  const { made } = await pending('traffic_routing');
  const mid = cacheMessage({ text: `approve ${made.short_code}` });
  const before = approvalCount();
  const first = await chat(made.request_id, { decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:${mid}` });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const approvalId = String(first.json.approval_id);
  assert.equal(approvalCount(), before + 1);

  const pageAgain = approveOnPage(made.request_id);
  assert.equal(pageAgain.status, 200);
  assert.equal(pageAgain.payload.approval_id, approvalId, 'the second place gets the first decision back');
  assert.equal(pageAgain.payload.replayed, true);
  assert.equal(approvalCount(), before + 1, 'the approved action is minted once');

  // A chat change request on the already-approved request is refused, not re-decided.
  const later = cacheMessage({ text: `changes ${made.short_code}` });
  const chatReopen = await chat(made.request_id, { decision: 'changes', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:${later}` });
  assert.equal(chatReopen.status, 409);
  assert.equal(chatReopen.json.error, 'request_not_pending');
  assert.equal(approvalCount(), before + 1);
  assert.equal(requestRow(made.request_id).status, 'approved');
  assert.equal(requestRow(made.request_id).approval_id, approvalId);
});

// ─────────────────────────────────────────────────────────────────────────────
// F53-A7 — the approval a blocked stage waits for is the same one record
// ─────────────────────────────────────────────────────────────────────────────

test('F53-A7: a blocked stage event stores the one approval id; the Answer path opens it and it decides once', async () => {
  const { recordFunnelEvent, getFunnelEvent } = await import('../../src/lib/funnel-runs');
  const { approvalRequestPath } = await import('../../src/lib/approval-requests');
  const scope = { companyId: 'company-f53-a7', locationId: 'location-f53-a7' };
  const { made } = await pending('report_delivery');

  // The blocked stage keeps the same id the approval doors know.
  const eventId = `f53-step-${made.request_id}`;
  const stepEvent = {
    event_id: eventId, run_id: 'run-f53', event_type: 'step', occurred_at: '2026-12-22T15:30:00Z',
    step: 'page.approve', state: 'now', line: 'Waiting for your yes on the page.',
    stage: 'pages', stage_state: 'waiting_on_owner', approval_id: made.request_id,
  };
  const storedEvent = recordFunnelEvent(scope, stepEvent);
  assert.equal(storedEvent.ok, true, JSON.stringify(storedEvent));
  const readEvent = getFunnelEvent(scope, eventId)!;
  assert.equal(readEvent.approval_id, made.request_id, 'the stage stores the approval record id');
  const rawColumn = db().prepare('SELECT approval_id FROM funnel_events WHERE company_id = ? AND event_id = ?').get(scope.companyId, eventId) as { approval_id: string };
  assert.equal(rawColumn.approval_id, made.request_id);

  // The Answer path opens that record: its own path, its own code, the three ways to answer.
  const opened = await getRequest(made.request_id);
  assert.equal(opened.status, 200);
  assert.equal(opened.json.path, approvalRequestPath(made.request_id));
  assert.equal(opened.json.approval_id, null);
  assert.deepEqual(opened.json.approve_by, ['command_center', 'telegram', 'chat_app']);

  // Deciding it in one place moves it once; the other place is told the same answer.
  const page = approveOnPage(made.request_id);
  assert.equal(page.status, 200);
  const approvalId = String(page.payload.approval_id);
  const before = approvalCount();
  const mid = cacheMessage({ text: `approve ${made.short_code}` });
  const chatAgain = await chat(made.request_id, { decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:${mid}` });
  assert.equal(chatAgain.status, 200);
  assert.equal(chatAgain.json.approval_id, approvalId, 'both places name the same one record');
  assert.equal(approvalCount(), before, 'the card is not decided twice');

  // The record the stage waits for is the one the gate reads back, linked to the same request.
  const rec = await getApproval(approvalId);
  assert.equal(rec.json.request_id, made.request_id);
  assert.equal(rec.json.active, true);

  // Replaying the same step event is a replay, not a second movement of the card.
  const replay = recordFunnelEvent(scope, stepEvent);
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.replayed, true);

  // The owner is asked nothing twice: registering the same binding again returns the decided request.
  const again = await register({
    kind: made.kind, location_id: made.location_id, action: made.action, object_key: made.object_key,
    plan_sha256: made.plan_sha256, title: made.title, summary: made.summary, requested_by: made.requested_by,
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.request_id, made.request_id);
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.status, 'approved');
  assert.equal(again.json.approval_id, approvalId);
});
