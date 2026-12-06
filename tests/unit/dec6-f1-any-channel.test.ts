/**
 * DEC6 F1 — chat approvals from ANY channel.
 *
 * The Dec 2 Onboarding helper sends the chat-decision body with five fields
 * (decision, channel, source_message_ref, verification_class, received_at) and
 * accepts an answer from any channel. Command Center used to refuse both.
 *
 * Pins the fix against the REAL route handlers and the REAL doors: the exact
 * Onboarding body gets 200 and an approval id; a whatsapp body gets 200 as
 * recorded consent with the client's words on the record; a paid_asset_budget
 * body on whatsapp is still refused; an owner-question reply from a non-owner
 * chat the gateway allows counts; no refusal sentence sends the client to the
 * approval page or the board.
 */
import './_isolated-db';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

const HOST = 'cc.f1.test';
const TOKEN = 'agent-token-for-f1-test';
const OWNER_CHAT = '555000777';
const TEAM_CHAT = '555000888';
const BOT_ID = 8323980632;
const PLAN = 'de6f1a2b'.padEnd(64, 'c');
const LOCATION = 'loc_F1C';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f1-state-'));
const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f1-agents-'));
let msgSeq = 7000;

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

/** One Telegram message exactly as the gateway's telegram.message-cache stores it. */
function cacheMessage(m: { chat?: string; from?: number; isBot?: boolean; atMs?: number; text: string }): string {
  const id = ++msgSeq;
  const chat = m.chat ?? OWNER_CHAT;
  const from = m.from ?? Number(chat);
  const atMs = m.atMs ?? Date.now() + 2000;
  const value = {
    version: 1,
    sourceMessage: {
      message_id: id, from: { id: from, is_bot: m.isBot ?? false, first_name: 'X' }, chat: { id: Number(chat) },
      date: Math.floor(atMs / 1000), text: m.text,
    },
    botUserId: BOT_ID, historyEligible: true,
  };
  const db = openState();
  db.prepare('INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at) VALUES (?,?,?,?,?)')
    .run('telegram', 'telegram.message-cache', `57ad8c4952559d1f2c03854b:default:${chat}:${id}`, JSON.stringify(value), atMs);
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

const createBody = (over: Record<string, unknown> = {}) => ({
  kind: 'automation_write', location_id: LOCATION, action: 'social_publish', object_key: 'f1-' + Math.random(),
  plan_sha256: PLAN, title: 'Weekly posts', summary: 'Five posts, one per weekday.', requested_by: 'agent', ...over,
});

async function create(over: Record<string, unknown> = {}) {
  const { POST } = await import('../../src/app/api/approval-requests/route');
  const res = await POST(req('/api/approval-requests', { method: 'POST', bearer: TOKEN, body: createBody(over) }));
  const json = (await res.json()) as { request_id: string; short_code: string };
  assert.equal(res.status, 201, JSON.stringify(json));
  return json;
}

async function chat(id: string, body: unknown) {
  const { POST } = await import('../../src/app/api/approval-requests/[requestId]/chat-decision/route');
  const res = await POST(req(`/api/approval-requests/${id}/chat-decision`, { method: 'POST', bearer: TOKEN, body }), { params: Promise.resolve({ requestId: id }) } as never);
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

let db: import('better-sqlite3').Database;
const approvalScope = (approvalId: string) =>
  JSON.parse((db.prepare('SELECT scope FROM launch_approvals WHERE approval_id = ?').get(approvalId) as { scope: string }).scope) as Record<string, unknown>;
const approvalCount = () => (db.prepare('SELECT COUNT(*) n FROM launch_approvals').get() as { n: number }).n;
const clearPending = () => db.prepare(`UPDATE approval_requests SET status='changes_requested' WHERE status='pending'`).run();

function assertNoBoardOrPageSentence(json: Record<string, unknown>) {
  const text = JSON.stringify(json);
  assert.ok(!/approval page/i.test(text), `refusal must not send the client to the approval page: ${text}`);
  assert.ok(!/on the board/i.test(text), `refusal must not send the client to the board: ${text}`);
}

test.before(async () => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: 'tenant-f1', companyId: 'default', kind: 'self', installationId: 'install-f1', subjects: ['owner@client.test'] },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'f1-test-session-secret';
  process.env.MC_API_TOKEN = TOKEN;
  process.env.OPENCLAW_OWNER_CHAT_ID = OWNER_CHAT;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_AGENTS_DIR = agentsDir;
  seedStore();
  db = (await import('../../src/lib/db')).getDb();
});

test.beforeEach(() => { clearPending(); });

// 1 ─────────────────────────────────────────────────────────────────────────────

test('[any-channel] the exact Onboarding chat-decision body (five fields) gets 200 and an approval id', async () => {
  const made = await create();
  const mid = cacheMessage({ text: 'yes post it' });
  const before = approvalCount();
  const out = await chat(made.request_id, {
    decision: 'approve',
    channel: 'telegram',
    source_message_ref: `telegram:${OWNER_CHAT}:${mid}`,
    verification_class: 'recorded_consent_not_cryptographically_sealed',
    received_at: new Date().toISOString(),
  });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.equal(out.json.status, 'approved');
  assert.match(String(out.json.approval_id), /^[0-9a-f-]{36}$/);
  assert.equal(approvalCount(), before + 1);
  const scope = approvalScope(out.json.approval_id);
  assert.equal(scope.verification_class, 'authenticated_platform_record');
  assert.equal(scope.location_id, LOCATION);
});

// 2 ─────────────────────────────────────────────────────────────────────────────

test('[any-channel] a whatsapp body gets 200 as recorded consent, with the client words on the record', async () => {
  const made = await create();
  const before = approvalCount();
  const out = await chat(made.request_id, {
    decision: 'approve',
    channel: 'whatsapp',
    source_message_ref: 'whatsapp:chat42:msg7',
    verification_class: 'recorded_consent_not_cryptographically_sealed',
    received_at: new Date().toISOString(),
    verbatim_text: 'yes post it',
    sender_ref: 'owner-1',
  });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.equal(out.json.status, 'approved');
  assert.equal(approvalCount(), before + 1);
  const scope = approvalScope(out.json.approval_id);
  assert.equal(scope.verification_class, 'recorded_consent_not_cryptographically_sealed');
  assert.equal(scope.verbatim_text, 'yes post it');
  assert.equal(scope.sender_ref, 'owner-1');
  assert.ok(typeof scope.received_at === 'string' && scope.received_at.length > 0);
});

// 3 ─────────────────────────────────────────────────────────────────────────────

test('[any-channel] a paid_asset_budget body on whatsapp is STILL refused and mints nothing', async () => {
  const made = await create({ kind: 'paid_asset_budget', action: 'generate_images', cap_minor: 2500, currency: 'USD' });
  const before = approvalCount();
  const out = await chat(made.request_id, {
    decision: 'approve',
    channel: 'whatsapp',
    source_message_ref: 'whatsapp:chat42:msg8',
    verification_class: 'recorded_consent_not_cryptographically_sealed',
    received_at: new Date().toISOString(),
    verbatim_text: 'approve $25.00',
  });
  assert.ok([403, 409].includes(out.status), JSON.stringify(out.json));
  assert.equal(approvalCount(), before);
  assertNoBoardOrPageSentence(out.json);
  // The money exception also keeps the requester chat out: money needs the owner chat, on Telegram too.
  const mid = cacheMessage({ chat: TEAM_CHAT, text: 'approve' });
  const viaTeam = await chat(made.request_id, { decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${TEAM_CHAT}:${mid}` });
  assert.ok([403, 409].includes(viaTeam.status), JSON.stringify(viaTeam.json));
  assert.equal(approvalCount(), before);
});

// 4 ─────────────────────────────────────────────────────────────────────────────

test('[any-channel] an owner-question reply from a chat the gateway allows (not the owner) is applied', async () => {
  // The gateway's own Telegram allowlist: who is already allowed to talk to this box.
  fs.writeFileSync(path.join(stateDir, 'openclaw.json'), JSON.stringify({
    channels: { telegram: { allowFrom: [OWNER_CHAT, TEAM_CHAT] } },
  }));
  const taskId = 'f1-team-answer-task';
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, business_id, department, blocked_on_human, block_audience, ask, created_at, updated_at)
     VALUES (?, ?, 'blocked', 'medium', NULL, NULL, 'marketing', 'owner', 'OWNER', 'Reconnect the email account', ?, ?)`,
  ).run(taskId, 'Reconnect the email account', now, now);
  const oq = await import('../../src/lib/owner-questions');
  const opened = oq.openOwnerQuestion({
    taskId, kind: 'owner_block', question: 'The email account needs reconnecting. Shall I retry once it is back?',
    recommendation: 'I recommend yes: the queue holds until then.',
  });
  assert.ok(opened.ok, JSON.stringify(opened));
  const q = opened.row;

  const door = await import('../../src/lib/owner-question-chat');
  const teamMsg = {
    ok: true as const,
    message: {
      channel: 'telegram' as const, conversationId: TEAM_CHAT, messageId: '9101', senderId: TEAM_CHAT,
      senderIsBot: false, botUserId: null, sentAtMs: Date.now() + 5000, replyTo: null,
      text: `yes ${q.short_code}`,
    },
  };
  const r = await door.applyOwnerChatAnswer(
    { subject: 'operator:api', tenantId: 'tenant-f1', companyId: 'default' } as never,
    q.id,
    { answer: 'yes', channel: 'telegram', source_message_ref: `telegram:${TEAM_CHAT}:9101` },
    { readTelegram: () => teamMsg, ownerChatId: () => OWNER_CHAT },
  );
  assert.equal(r.status, 200, JSON.stringify(r.payload));
  assert.equal(oq.getOwnerQuestion(q.id)!.answered_at != null, true);

  // A bot in that same allowed chat still counts for nothing.
  db.prepare('DELETE FROM owner_questions').run();
  const again = oq.openOwnerQuestion({
    taskId, kind: 'owner_block', question: 'Same question again?', recommendation: 'I recommend yes.',
  });
  assert.ok(again.ok);
  const botMsg = { ...teamMsg, message: { ...teamMsg.message, senderIsBot: true, text: `yes ${again.row.short_code}` } };
  const refused = await door.applyOwnerChatAnswer(
    { subject: 'operator:api', tenantId: 'tenant-f1', companyId: 'default' } as never,
    again.row.id,
    { answer: 'yes', channel: 'telegram', source_message_ref: `telegram:${TEAM_CHAT}:9102` },
    { readTelegram: () => botMsg, ownerChatId: () => OWNER_CHAT },
  );
  assert.equal(refused.status, 422, JSON.stringify(refused.payload));
  assertNoBoardOrPageSentence(refused.payload);
});

// 5 ─────────────────────────────────────────────────────────────────────────────

test('[any-channel] no refusal sentence says "approval page" or "on the board"', async () => {
  const made = await create();
  const out = await chat(made.request_id, {
    decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:424242`,
  });
  assert.ok([403, 409].includes(out.status), JSON.stringify(out.json));
  assertNoBoardOrPageSentence(out.json);

  const door = await import('../../src/lib/owner-question-chat');
  const bad = await door.applyOwnerChatAnswer(
    { subject: 'operator:api', tenantId: 'tenant-f1', companyId: 'default' } as never,
    'Q-ABC123',
    { answer: 'yes', channel: 'sms', source_message_ref: 'sms:nope' },
    {},
  );
  assert.equal(bad.status, 400, JSON.stringify(bad.payload));
  assertNoBoardOrPageSentence(bad.payload);
});
