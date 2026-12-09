/**
 * WS22-e — the "waiting on you" list includes owner-blocked cards (G3, G4, G17).
 *
 * A card paused for the owner with no open question was invisible: the five
 * sources in attention.ts were approvals, questions, campaigns, social posts
 * and launch stages, and a blocked card with nothing to answer matched none.
 *
 * Seeds ONE owner-blocked card on an otherwise empty board and proves:
 *   - GET /api/attention returns 0 on main (the card is in no source) and 1 on
 *     the branch, as source 'blocked' with the fan-out's own T-<id> code;
 *   - resuming the card through the owner's own door clears it, back to 0;
 *   - a card blocked for the SYSTEM is never listed.
 *
 * Runs against a throwaway DB. `_isolated-db` MUST stay the first import.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { getDb, run } from '../../src/lib/db';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';

const HOST = 'cc.attention-blocked.test';
const OWNER = 'owner@attention-blocked.test';
const TENANT = 'tenant-attention-blocked';
const COMPANY = 'default';

let ownerCookie = '';

async function routeGet(): Promise<Response> {
  const { GET } = await import('../../src/app/api/attention/route');
  return GET(new NextRequest(`http://${HOST}/api/attention`, {
    method: 'GET',
    headers: { host: HOST, cookie: ownerCookie },
  }));
}

type Body = { count: number; items: Array<{ key: string; source: string; code: string }> };

test.before(async () => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: {
      tenantId: TENANT, companyId: COMPANY, kind: 'self', installationId: 'install-attention-blocked',
      subjects: [OWNER],
    },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'attention-blocked-session-secret';
  ownerCookie = `mc_tenant_session=${await signTenantGrant({
    purpose: 'session', tenantId: TENANT, companyId: COMPANY, subject: OWNER, host: HOST,
    installationId: 'install-attention-blocked', exp: Date.now() / 1000 + 3600, nonce: 'n-owner-b',
  })}`;
  getDb();
  run(`INSERT INTO workspaces (id, name, slug) VALUES ('ws-blocked', 'Blocked workspace', 'ws-blocked')`);
});

test('one owner-blocked card: 0 on main, 1 on the branch with the fan-out T-code', async () => {
  const nowIso = new Date().toISOString();
  // No blocked_on_human: a human-blocked card must carry an ask, and this card
  // deliberately has nothing to answer — that is the population WS22-e adds.
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, created_at, updated_at, block_audience, block_reason, block_needs)
     VALUES ('task-b-1', 'Owner blocked card', 'blocked', 'medium', 'ws-blocked', ?, ?, 'OWNER', 'Needs your yes', 'Approve the budget')`,
    [nowIso, nowIso],
  );

  const res = await routeGet();
  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;

  // On main the card is in no source and this is the ONLY row on the board, so
  // main returns count 0 and the branch returns count 1. One assertion covers
  // both: the count is one and that one row is the blocked card.
  assert.equal(body.count, 1, `expected 1 waiting item, got ${body.count}`);
  assert.equal(body.items[0].source, 'blocked');
  assert.equal(body.items[0].key, 'blocked:task-b-1');
  assert.equal(body.items[0].code, 'T-TASK-B', 'the same T-<id> code the fan-out uses');

  // The owner answers by resuming the card through the door the board uses.
  const { POST } = await import('../../src/app/api/tasks/[id]/resume/route');
  const resumed = await POST(
    new NextRequest(`http://${HOST}/api/tasks/task-b-1/resume`, {
      method: 'POST',
      headers: { host: HOST, cookie: ownerCookie },
    }),
    { params: Promise.resolve({ id: 'task-b-1' }) },
  );
  assert.equal(resumed.status, 200, await resumed.text());

  const after = (await (await routeGet()).json()) as Body;
  assert.equal(after.count, 0, 'the item clears when the card is unblocked');
});

test('a card blocked for the system is never listed', async () => {
  const nowIso = new Date().toISOString();
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, created_at, updated_at, block_audience, block_reason)
     VALUES ('task-b-2', 'System blocked card', 'blocked', 'medium', 'ws-blocked', ?, ?, 'SYSTEM', 'Our side')`,
    [nowIso, nowIso],
  );
  const body = (await (await routeGet()).json()) as Body;
  assert.equal(body.count, 0);
  assert.ok(!body.items.some((i) => i.key === 'blocked:task-b-2'));
});
