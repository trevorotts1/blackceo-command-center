/**
 * E7 — one "waiting on you" list.
 *
 * Seeds one row of each source (a pending approval, an open question, a
 * campaign awaiting approval, a parked social post, a blocked launch stage,
 * one owner-blocked card), then proves:
 *   - the read API (/api/attention) returns exactly six rows, one per source;
 *   - the header badge's count is that same six;
 *   - every row's four-part text passes E1's plain-message checker;
 *   - answering the approval removes it from the list, leaving five;
 *   - the owner-blocked card rides as its own source with the fan-out's own
 *     T-code, and unblocking the card clears it.
 *
 * Runs against a throwaway DB. `_isolated-db` MUST stay the first import.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { getDb, run } from '../../src/lib/db';
import { migrations } from '../../src/lib/db/migrations';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { ensurePublishQueueApprovalColumns } from '../../src/lib/social/publish-approval';
import { ensureLaunchSchema } from '../../src/lib/launch-ability-runs';
import { listAttention } from '../../src/lib/attention';
import { checkPlainMessage } from '../../src/lib/plain-message';

const HOST = 'cc.attention.test';
const OWNER = 'owner@attention.test';
const TOKEN = 'agent-token-for-attention-test';
const TENANT = 'tenant-attention';
const COMPANY = 'default';

let ownerCookie = '';

type AttentionMod = typeof import('../../src/lib/attention');

async function routeGet(): Promise<Response> {
  const { GET } = await import('../../src/app/api/attention/route');
  return GET(new NextRequest(`http://${HOST}/api/attention`, {
    method: 'GET',
    headers: { host: HOST, cookie: ownerCookie },
  }));
}

test.before(async () => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: {
      tenantId: TENANT, companyId: COMPANY, kind: 'self', installationId: 'install-attention',
      subjects: [OWNER],
    },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'attention-test-session-secret';
  process.env.MC_API_TOKEN = TOKEN;
  ownerCookie = `mc_tenant_session=${await signTenantGrant({
    purpose: 'session', tenantId: TENANT, companyId: COMPANY, subject: OWNER, host: HOST,
    installationId: 'install-attention', exp: Date.now() / 1000 + 3600, nonce: 'n-owner',
  })}`;
  getDb();
});

test('an empty board yields an empty list and an empty page', async () => {
  const list = listAttention({ tenantId: TENANT, companyId: COMPANY, sharedHost: false });
  assert.equal(list.count, 0);
  assert.deepEqual(list.items, []);
});

test('seed one of each source: route returns six rows, the badge count is six', async () => {
  const now = new Date();
  const nowIso = now.toISOString();
  const later = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();

  // 1. pending approval (approval_requests)
  run(
    `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
       title, summary, preview_json, requested_by, status, expires_at, created_at, cap_minor, currency)
     VALUES (?, ?, 'publish', 'loc_A', 'publish', 'social:week', ?, ?, ?, '{}', 'social-agent', 'pending', ?, ?, NULL, NULL)`,
    ['req-attention-1', TENANT, 'a'.repeat(64), 'Approval: November social plan',
      'Seven posts across two channels, one per day.', later, nowIso],
  );

  // 2. open owner question — the card must still wait on the owner
  run(
    `INSERT INTO workspaces (id, name, slug) VALUES ('ws-attention', 'Attention workspace', 'ws-attention')`,
  );
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, created_at, updated_at, blocked_on_human, block_audience, block_reason, block_needs, ask)
     VALUES ('task-attention-q', 'Question card', 'blocked', 'medium', 'ws-attention', ?, ?, 'owner', 'OWNER', 'Needs a choice', 'Pick the audience', 'Who is this for?')`,
    [nowIso, nowIso],
  );
  run(
    `INSERT INTO owner_questions (id, task_id, kind, short_code, question, recommendation, asked_at)
     VALUES ('oq-attention-1', 'task-attention-q', 'owner_block', 'Q-ABC123', 'Who is this for?', 'Your email list', ?)`,
    [nowIso],
  );

  // 3. campaign awaiting approval (campaigns.status = 'review')
  run(
    `INSERT INTO campaigns (id, name, status, created_at, updated_at) VALUES ('camp-attention-1', 'Spring launch campaign', 'review', ?, ?)`,
    [nowIso, nowIso],
  );

  // 4. social post parked for approval (publish_queue)
  ensurePublishQueueApprovalColumns();
  run(
    `INSERT INTO publish_queue (id, company_id, topic, platforms, status, created_at, updated_at)
     VALUES ('pq-attention-1', ?, 'Weekend teaser', '["instagram"]', 'awaiting_approval', ?, ?)`,
    [COMPANY, nowIso, nowIso],
  );

  // 5. launch stage blocked (launch_runs)
  ensureLaunchSchema();
  run(
    `INSERT INTO launch_runs (run_id, skill, ability_slug, overall, blocked_stage, created_at, updated_at)
     VALUES ('run-attention-1', 49, 'signature-funnel', 'blocked', 'offer-review', ?, ?)`,
    [nowIso, nowIso],
  );

  // 6. owner-blocked card with NO open question (the fan-out's own population)
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, created_at, updated_at, block_audience, block_reason, block_needs)
     VALUES ('task-attention-b1', 'Owner blocked card', 'blocked', 'medium', 'ws-attention', ?, ?, 'OWNER', 'Needs your yes', 'Approve the budget')`,
    [nowIso, nowIso],
  );

  const res = await routeGet();
  assert.equal(res.status, 200);
  const body = (await res.json()) as AttentionMod extends never ? never : {
    count: number;
    items: Array<{ key: string; source: string; code: string; title: string; text: string; plain_ok: boolean; actions: unknown[]; link: string }>;
  };
  assert.equal(body.count, 6, 'the route returns six rows, one per source');
  const sources = body.items.map((i) => i.source).sort();
  assert.deepEqual(sources, ['approval', 'blocked', 'campaign', 'launch', 'question', 'social']);
  for (const item of body.items) {
    assert.ok(item.key, 'every row has a key');
    assert.ok(item.code, 'every row carries a code');
    assert.ok(item.title, 'every row has a title');
    assert.equal(item.plain_ok, true, `row ${item.key} text must pass E1's checker: ${item.text}`);
    assert.ok(Array.isArray(item.actions) && item.actions.length > 0, 'every row has an action');
    assert.ok(item.link.startsWith('/'), 'every row links inside the app');
    // The text is the four-part shape: what + why + best step + code.
    assert.match(item.text, /Best next step:/);
    assert.ok(item.text.trim().endsWith(item.code) || item.text.includes(`Code: ${item.code}`));
  }
});

test('the header badge counts the same list', async () => {
  const list = listAttention({ tenantId: TENANT, companyId: COMPANY, sharedHost: false });
  assert.equal(list.count, 6);
});

test('answering the approval removes it from the list', async () => {
  // Answer through the owner door: approve via the page's server action.
  const { decideApprovalRequest } = await import('../../src/lib/approval-requests');
  const ctx = {
    tenantId: TENANT, companyId: COMPANY, clientId: null, kind: 'self' as const,
    subject: (OWNER as string).toLowerCase(), host: HOST, installationId: 'install-attention',
  };
  const res = decideApprovalRequest(ctx, 'req-attention-1', { decision: 'approve' });
  assert.equal(res.status, 200, JSON.stringify(res.payload));

  const body = (await (await routeGet()).json()) as { count: number; items: Array<{ source: string }> };
  assert.equal(body.count, 5);
  assert.ok(!body.items.some((i) => i.source === 'approval'));
});

test('an owner-blocked card is listed once, with the fan-out code, and clears when unblocked', async () => {
  const list = listAttention({ tenantId: TENANT, companyId: COMPANY, sharedHost: false });
  const rows = list.items.filter((i) => i.source === 'blocked');
  assert.equal(rows.length, 1, 'the owner-blocked card is its own row');
  assert.equal(rows[0].key, 'blocked:task-attention-b1');
  assert.equal(rows[0].code, 'T-TASK-A', 'same T-<id> code the fan-out uses (first six characters)');
  assert.equal(rows[0].plain_ok, true, rows[0].text);

  // Unblocking the card removes it: the query reads status, not a copy.
  run(`UPDATE tasks SET status = 'backlog', block_audience = NULL WHERE id = 'task-attention-b1'`);
  const after = listAttention({ tenantId: TENANT, companyId: COMPANY, sharedHost: false });
  assert.equal(after.count, 4);
  assert.ok(!after.items.some((i) => i.source === 'blocked'));
});

test('a blocked card that also asks a question is listed once, as a question', () => {
  // task-attention-q is blocked OWNER and has an open question: source 2 owns it.
  const list = listAttention({ tenantId: TENANT, companyId: COMPANY, sharedHost: false });
  assert.equal(list.items.filter((i) => i.source === 'question').length, 1);
  assert.ok(!list.items.some((i) => i.source === 'blocked'));
});

test('reading the list never writes: no reminder counter or push stamp moves', async () => {
  const before = getDb().prepare('SELECT * FROM owner_questions WHERE id = ?').get('oq-attention-1') as Record<string, unknown>;
  run('PRAGMA busy_timeout = 5000');
  await routeGet();
  const after = getDb().prepare('SELECT * FROM owner_questions WHERE id = ?').get('oq-attention-1') as Record<string, unknown>;
  assert.equal(after.reminder_count, before.reminder_count);
  assert.equal(after.last_reminded_at, before.last_reminded_at);
  assert.equal(after.pushed_at, before.pushed_at);
  assert.equal(after.answered_at, before.answered_at);
});

test('every row in a fresh union passes the plain checker (regression guard)', () => {
  const list = listAttention({ tenantId: TENANT, companyId: COMPANY, sharedHost: false });
  assert.ok(list.items.length > 0);
  for (const item of list.items) {
    const checked = checkPlainMessage(item.text);
    assert.deepEqual(checked.problems, [], `${item.key}: ${item.text}`);
  }
});

// Keep the unused-import guard honest: `Database`/`migrations` are loaded by
// `_isolated-db` + `getDb()`; reference them so a future refactor cannot drop
// the isolated-DB contract silently.
void Database;
void migrations;
