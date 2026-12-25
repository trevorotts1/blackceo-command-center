/**
 * DEC6 F3 — Command Center reads the SAME owner-approval contract as Onboarding.
 *
 * The December 2 mismatch (helper sent eight chat-decision fields and nine kinds;
 * Command Center accepted four and three) was not caught because the helper's
 * test uses a stand-in server that accepts any body. This test reads the shared
 * contract file (tests/fixtures/owner-approval-contract.json, the same bytes as
 * Onboarding's shared-utils/owner_approval/contract.json) and proves Command
 * Center accepts every field and every kind in it, and nothing outside it.
 *
 * The digest pin exists because the accepted field list is private to
 * chat-approvals.ts: a behavioural probe can show a contract field IS accepted
 * but cannot enumerate the accepted set. Editing either side's copy without
 * re-pinning both copies must fail here.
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

const HOST = 'cc.f3.test';
const TOKEN = 'agent-token-for-f3-test';
const OWNER_CHAT = '555000999';
const BOT_ID = 8323980632;
const PLAN = 'f30a1b2c'.padEnd(64, 'd');
const LOCATION = 'loc_F3C';

const CONTRACT_PATH = path.join(__dirname, '..', 'fixtures', 'owner-approval-contract.json');
const CONTRACT_RAW = fs.readFileSync(CONTRACT_PATH);
const CONTRACT = JSON.parse(CONTRACT_RAW.toString('utf8')) as {
  chat_decision: { required_fields: string[]; optional_fields: string[] };
  decisions: string[];
  kinds: string[];
};
/** sha256 of the contract file as committed; re-pin in the same commit as both copies. */
const CONTRACT_SHA256 = 'b45b0885fec015799a3142e5ad237eb129f7211935e09be8b2b4da9d2b9b98c8';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f3-state-'));
const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f3-agents-'));
let msgSeq = 8100;

function openState() {
  return new Database(path.join(stateDir, 'openclaw.sqlite'));
}

function seedStore() {
  const db = openState();
  db.exec(`CREATE TABLE IF NOT EXISTS plugin_state_entries (
    plugin_id TEXT NOT NULL, namespace TEXT NOT NULL, entry_key TEXT NOT NULL, value_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (plugin_id, namespace, entry_key)) STRICT`);
  db.close();
}

function cacheMessage(text: string): string {
  const id = ++msgSeq;
  const atMs = Date.now() + 2000;
  const value = {
    version: 1,
    sourceMessage: {
      message_id: id, from: { id: Number(OWNER_CHAT), is_bot: false, first_name: 'X' },
      chat: { id: Number(OWNER_CHAT) }, date: Math.floor(atMs / 1000), text,
    },
    botUserId: BOT_ID, historyEligible: true,
  };
  const db = openState();
  db.prepare('INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at) VALUES (?,?,?,?,?)')
    .run('telegram', 'telegram.message-cache', `57ad8c4952559d1f2c03854b:default:${OWNER_CHAT}:${id}`, JSON.stringify(value), atMs);
  db.close();
  return String(id);
}

function req(url: string, init: { bearer?: string; method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { host: HOST, 'content-type': 'application/json' };
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  return new NextRequest(`http://${HOST}${url}`, {
    method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const COPY_WORDS = 'status: APPROVED\n\nBake better bread.\n';
const createBody = (kind: string, n: number) => ({
  kind, location_id: LOCATION, action: 'register', object_key: `f3-${kind}-${n}`,
  plan_sha256: kind === 'copy' ? crypto.createHash('sha256').update(COPY_WORDS).digest('hex') : PLAN, title: `Approval for ${kind}`, summary: `Owner approval of kind ${kind}.`,
  requested_by: 'agent',
  ...(kind === 'paid_asset_budget' ? { cap_minor: 2500, currency: 'USD' } : {}),
  ...(kind === 'copy' ? { preview: { text: COPY_WORDS } } : {}),
});

async function create(kind: string, n = 1) {
  const { POST } = await import('../../src/app/api/approval-requests/route');
  const res = await POST(req('/api/approval-requests', { method: 'POST', bearer: TOKEN, body: createBody(kind, n) }));
  return { status: res.status, json: (await res.json()) as { request_id: string } };
}

async function chat(id: string, body: unknown) {
  const { POST } = await import('../../src/app/api/approval-requests/[requestId]/chat-decision/route');
  const res = await POST(
    req(`/api/approval-requests/${id}/chat-decision`, { method: 'POST', bearer: TOKEN, body }),
    { params: Promise.resolve({ requestId: id }) } as never,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** A body carrying `extra` on top of the contract's required fields, with a fresh real message. */
function contractBody(extra: Record<string, string> = {}, text = 'approve') {
  const mid = cacheMessage(text);
  const base: Record<string, string> = {
    decision: CONTRACT.decisions[0],
    channel: 'telegram',
    source_message_ref: `telegram:${OWNER_CHAT}:${mid}`,
    verification_class: 'recorded_consent_not_cryptographically_sealed',
    received_at: new Date().toISOString(),
  };
  return { ...base, ...extra };
}

test.before(() => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: 'tenant-f3', companyId: 'default', kind: 'self', installationId: 'install-f3', subjects: ['owner@client.test'] },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'f3-test-session-secret';
  process.env.MC_API_TOKEN = TOKEN;
  process.env.OPENCLAW_OWNER_CHAT_ID = OWNER_CHAT;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_AGENTS_DIR = agentsDir;
  seedStore();
});

test.beforeEach(async () => {
  await import('../../src/lib/db');
  const { getDb } = await import('../../src/lib/db');
  getDb().prepare(`UPDATE approval_requests SET status='changes_requested' WHERE status='pending'`).run();
});

test('[contract] the committed copy is the pinned one (edit it only with the other repo)', () => {
  assert.equal(crypto.createHash('sha256').update(CONTRACT_RAW).digest('hex'), CONTRACT_SHA256);
});

test('[contract] Command Center accepts exactly the contract kinds', async () => {
  const { REQUEST_KINDS } = await import('../../src/lib/approval-requests');
  const { APPROVAL_KINDS } = await import('../../src/lib/launch-approvals');
  assert.deepEqual([...REQUEST_KINDS].sort(), [...CONTRACT.kinds].sort());
  assert.deepEqual([...APPROVAL_KINDS].sort(), [...CONTRACT.kinds].sort());
});

test('[contract] the chat-decision body field set EQUALS the contract, both directions', async () => {
  // G9: BODY_FIELDS is private to chat-approvals.ts, so no behavioural probe can
  // enumerate it (a refusal shows one extra field at a time). Without this the
  // Command Center could accept a field the contract never lists, and Onboarding
  // could never know. Equality, not superset: a field the file lacks fails here.
  const { BODY_FIELDS } = await import('../../src/lib/chat-approvals');
  const contractFields = [...CONTRACT.chat_decision.required_fields, ...CONTRACT.chat_decision.optional_fields];
  assert.deepEqual([...BODY_FIELDS].sort(), [...contractFields].sort(),
    'chat-approvals.ts BODY_FIELDS and contract.json required+optional fields have drifted');
});

test('[contract] every kind in the file registers a request', async () => {
  for (const [n, kind] of CONTRACT.kinds.entries()) {
    const made = await create(kind, n);
    assert.equal(made.status, 201, `${kind} refused: ${JSON.stringify(made.json)}`);
    assert.ok(made.json.request_id);
  }
});

test('[contract] the required fields alone are accepted and approve', async () => {
  const made = await create('publish');
  const out = await chat(made.json.request_id, contractBody());
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.equal(out.json.status, 'approved');
});

test('[contract] each optional field in the file is accepted beside them', async () => {
  const extraFor: Record<string, string> = { note: 'shorter headline', verbatim_text: 'yes post it', sender_ref: 'owner-1' };
  for (const field of CONTRACT.chat_decision.optional_fields) {
    const made = await create('automation_write', 20 + CONTRACT.chat_decision.optional_fields.indexOf(field));
    const out = await chat(made.json.request_id, contractBody({ [field]: extraFor[field] ?? 'x' }));
    assert.equal(out.status, 200, `${field} refused: ${JSON.stringify(out.json)}`);
  }
});

test('[contract] a field outside the file is refused, never ignored', async () => {
  const made = await create('publish', 30);
  const out = await chat(made.json.request_id, contractBody({ approval_id: 'apr_smuggled' }));
  assert.equal(out.status, 400, JSON.stringify(out.json));
  assert.equal(out.json.error, 'unknown_field');
});

test('[contract] every contract decision is accepted, one outside it is refused', async () => {
  const said: Record<string, string> = { approve: 'approve', changes: 'changes: shorter headline' };
  for (const [n, decision] of CONTRACT.decisions.entries()) {
    const made = await create('publish', 40 + n);
    const out = await chat(made.json.request_id, { ...contractBody({}, said[decision] ?? 'approve'), decision });
    assert.equal(out.status, 200, `${decision} refused: ${JSON.stringify(out.json)}`);
  }
  const made = await create('publish', 49);
  const out = await chat(made.json.request_id, { ...contractBody(), decision: 'maybe' });
  assert.equal(out.status, 400, JSON.stringify(out.json));
});
