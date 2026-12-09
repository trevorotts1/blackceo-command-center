/**
 * DEC8 ROW G22 — "Any allowed team member may answer; money stays owner-only"
 * (order rows P2#57 to P2#59, decision D3 in DEC 6 FIXES AI WORKFORCE.md:642).
 *
 * D3, the two halves, proven here on the real doors:
 *   (a) a team member in a chat the gateway itself allows
 *       (`channels.telegram.allowFrom`) may ANSWER an owner question;
 *   (b) MONEY stays owner-only: a `paid_asset_budget` may not be approved from
 *       a webchat session that is not the owner's own session, even though that
 *       turn exists in the gateway's record and shows the amount.
 *
 * The red this file proved on `main`: `decideApprovalFromChat` accepted a money
 * approval from ANY webchat transcript (the only webchat check was "a user-role
 * turn in a session file"), so any person or agent writing in any agent's
 * webchat session could spend the owner's money. The fix names the owner's own
 * session (`OPENCLAW_OWNER_SESSION_KEY`, else `.workforce-build-state.json`
 * `ownerSessionKey` — the same source the morning report reads) and refuses
 * money from every other session, fail-closed when no owner session is known.
 *
 * Node built-in runner (CI's `npm run test:unit` glob runs it):
 *   node --import tsx --import ./tests/setup/no-owner-telegram.ts \
 *        --import ./tests/setup/tmp-sandbox.ts --test tests/unit/dec8-row-g22-team-answer-money.test.ts
 */
import './_isolated-db';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

const HOST = 'cc.g22.test';
const TOKEN = 'agent-token-for-g22-test';
const OWNER_CHAT = '555000701';
const TEAM_CHAT = '555000702';
const BOT_ID = 8323980632;
const PLAN = 'de22a1b2'.padEnd(64, 'f');
const LOCATION = 'loc_G22';

const OWNER_SESSION = 'agent:main:webchat:g22-owner';
const TEAM_SESSION = 'agent:social:webchat:g22-teammate';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-g22-state-'));
const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-g22-agents-'));
let msgSeq = 9200;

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

/** One Telegram message exactly as the gateway's message-cache stores it. */
function cacheMessage(m: { chat?: string; text: string; atMs?: number }): string {
  const id = ++msgSeq;
  const chat = m.chat ?? OWNER_CHAT;
  const atMs = m.atMs ?? Date.now() + 2000;
  const value = {
    version: 1,
    sourceMessage: {
      message_id: id, from: { id: Number(chat), is_bot: false, first_name: 'X' }, chat: { id: Number(chat) },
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

/** One webchat session transcript: <agentsDir>/<agent>/sessions/<session>.jsonl */
function transcript(agent: string, session: string, id: string, text: string): void {
  const dir = path.join(agentsDir, agent, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), JSON.stringify({
    type: 'message', id, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] },
  }) + '\n');
}

function req(url: string, init: { bearer?: string; method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { host: HOST, 'content-type': 'application/json' };
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  return new NextRequest(`http://${HOST}${url}`, {
    method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const createBody = (over: Record<string, unknown> = {}) => ({
  kind: 'publish', location_id: LOCATION, action: 'publish', object_key: 'g22-' + Math.random(),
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
  const res = await POST(
    req(`/api/approval-requests/${id}/chat-decision`, { method: 'POST', bearer: TOKEN, body }),
    { params: Promise.resolve({ requestId: id }) } as never,
  );
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

const wc = (decision: 'approve' | 'changes', session: string, mid: string) =>
  ({ decision, channel: 'webchat', source_message_ref: `webchat:${session}:${mid}` });

let db: import('better-sqlite3').Database;
const approvalCount = () => (db.prepare('SELECT COUNT(*) n FROM launch_approvals').get() as { n: number }).n;
const clearPending = () => db.prepare(`UPDATE approval_requests SET status='changes_requested' WHERE status='pending'`).run();

test.before(async () => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: 'tenant-g22', companyId: 'default', kind: 'self', installationId: 'install-g22', subjects: ['owner@client.test'] },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'g22-test-session-secret';
  process.env.MC_API_TOKEN = TOKEN;
  process.env.OPENCLAW_OWNER_CHAT_ID = OWNER_CHAT;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_AGENTS_DIR = agentsDir;
  db = (await import('../../src/lib/db')).getDb();
  seedStore();
});

test.beforeEach(() => { clearPending(); });

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  for (const d of [stateDir, agentsDir]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

// (a) GUARD — grounded on main, must stay green: a team member in a chat the
// gateway itself allows may ANSWER an owner question (decision D3's default).
test('[G22-a] a team member in an allowlisted chat may answer an owner question', async () => {
  fs.writeFileSync(path.join(stateDir, 'openclaw.json'), JSON.stringify({
    channels: { telegram: { allowFrom: [OWNER_CHAT, TEAM_CHAT] } },
  }));
  const taskId = 'g22-team-answer-task';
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
  db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('blocked', taskId);
  const q = opened.row;

  const door = await import('../../src/lib/owner-question-chat');
  const teamMsg = {
    ok: true as const,
    message: {
      channel: 'telegram' as const, conversationId: TEAM_CHAT, messageId: '9301', senderId: TEAM_CHAT,
      senderIsBot: false, botUserId: null, sentAtMs: Date.now() + 5000, replyTo: null,
      text: `yes ${q.short_code}`,
    },
  };
  const r = await door.applyOwnerChatAnswer(
    { subject: 'operator:api', tenantId: 'tenant-g22', companyId: 'default' } as never,
    q.id,
    { answer: 'yes', channel: 'telegram', source_message_ref: `telegram:${TEAM_CHAT}:9301` },
    { readTelegram: () => teamMsg, ownerChatId: () => OWNER_CHAT },
  );
  assert.equal(r.status, 200, JSON.stringify(r.payload));
  assert.ok(oq.getOwnerQuestion(q.id)!.answered_at, 'the team member\'s answer was applied');
});

// (b) THE RED on main: money from a NON-owner webchat session. The turn exists
// in the gateway record and shows the amount, but it is not the owner's session,
// so it must be refused and mint nothing.
test('[G22-b] a money approval from a webchat session that is not the owner\'s is refused and mints nothing', async () => {
  const budget = await create({ kind: 'paid_asset_budget', action: 'generate_images', cap_minor: 2500, currency: 'USD' });
  transcript('social', TEAM_SESSION, 'u-team-g22-1', `approve $25.00 ${budget.short_code}`);
  const before = approvalCount();
  const out = await chat(budget.request_id, wc('approve', TEAM_SESSION, 'u-team-g22-1'));
  assert.equal(out.status, 403, `a non-owner session must not spend money: ${JSON.stringify(out.json)}`);
  assert.equal(out.json.error, 'paid_asset_needs_owner_session');
  assert.equal(approvalCount(), before, 'nothing was minted');
  const row = db.prepare('SELECT status FROM approval_requests WHERE request_id = ?').get(budget.request_id) as { status: string };
  assert.equal(row.status, 'pending', 'the request is still waiting for the owner');
});

// (b2) Fail-closed: with NO owner session known, money never goes through webchat.
test('[G22-b2] money on webchat fails closed when no owner session is known', async () => {
  const budget = await create({ kind: 'paid_asset_budget', action: 'generate_images', cap_minor: 2500, currency: 'USD' });
  transcript('main', 'agent:main:webchat:some-unknown', 'u-g22-unknown', `approve $25.00 ${budget.short_code}`);
  const out = await chat(budget.request_id, wc('approve', 'agent:main:webchat:some-unknown', 'u-g22-unknown'));
  assert.equal(out.status, 403, JSON.stringify(out.json));
  assert.equal(out.json.error, 'paid_asset_needs_owner_session');
});

// (b3) The owner's OWN session still spends (the fix must not break the gate's
// legitimate path): named by OPENCLAW_OWNER_SESSION_KEY, amount shown in words.
test('[G22-b3] the owner\'s own webchat session can still approve money', async () => {
  process.env.OPENCLAW_OWNER_SESSION_KEY = OWNER_SESSION;
  try {
    const budget = await create({ kind: 'paid_asset_budget', action: 'generate_images', cap_minor: 2500, currency: 'USD' });
    transcript('main', OWNER_SESSION, 'u-owner-g22-1', `approve $25.00 ${budget.short_code}`);
    const before = approvalCount();
    const out = await chat(budget.request_id, wc('approve', OWNER_SESSION, 'u-owner-g22-1'));
    assert.equal(out.status, 200, JSON.stringify(out.json));
    assert.equal(approvalCount(), before + 1, 'the owner\'s yes minted one approval');
  } finally {
    delete process.env.OPENCLAW_OWNER_SESSION_KEY;
  }
});

// GUARD — money stays owner-only on Telegram too (already true on main; kept so
// the order's money half is proven on both chat lanes in one place).
test('[G22-b4] a team chat cannot mint money on Telegram either', async () => {
  const budget = await create({ kind: 'paid_asset_budget', action: 'generate_images', cap_minor: 2500, currency: 'USD' });
  const mid = cacheMessage({ chat: TEAM_CHAT, text: `approve $25.00 ${budget.short_code}` });
  const before = approvalCount();
  const out = await chat(budget.request_id, { decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${TEAM_CHAT}:${mid}` });
  assert.equal(out.status, 403, JSON.stringify(out.json));
  assert.equal(approvalCount(), before);
});
