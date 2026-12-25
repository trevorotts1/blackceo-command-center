/**
 * The approval kind `copy`: the owner's yes to the exact words of one page (Skill 6).
 * Drives the REAL route handlers, migrations and owner decision on an isolated DB.
 */
import './_isolated-db';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import type { TenantContext } from '../../src/lib/auth/tenant-context';

const HOST = 'cc.copy.test';
const TOKEN = 'agent-token-for-copy-test';
const OWNER = 'owner@client.test';
const WORDS = '# Sourdough class\nstatus: APPROVED\n\nBake better bread — in one afternoon.\n';
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

const req = (url: string, init: { bearer?: string; cookie?: string; body?: unknown } = {}) => new NextRequest(`http://${HOST}${url}`, {
  method: init.body === undefined ? 'GET' : 'POST',
  headers: {
    host: HOST, 'content-type': 'application/json',
    ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}), ...(init.cookie ? { cookie: init.cookie } : {}),
  },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});

const body = (over: Record<string, unknown> = {}) => ({
  kind: 'copy', location_id: 'loc_COPYTEST', action: 'page.copy', object_key: 'job-1', plan_sha256: sha(WORDS),
  title: 'The words of your page', summary: 'Please read the words of your page.', preview: { text: WORDS }, ...over,
});

async function ask(b: Record<string, unknown>) {
  const { POST } = await import('../../src/app/api/approval-requests/route');
  const res = await POST(req('/api/approval-requests', { bearer: TOKEN, body: b }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

let owner: TenantContext;
let agent: TenantContext;

test.before(async () => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: 'tenant-copy', companyId: 'default', kind: 'self', installationId: 'install-copy', subjects: [OWNER] },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'copy-test-session-secret';
  process.env.MC_API_TOKEN = TOKEN;
  const { signTenantGrant, resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  const jwt = await signTenantGrant({
    purpose: 'session', tenantId: 'tenant-copy', companyId: 'default', subject: OWNER, host: HOST,
    installationId: 'install-copy', exp: Date.now() / 1000 + 3600, nonce: 'n-copy',
  });
  owner = await resolveTenantContext(req('/x', { cookie: `mc_tenant_session=${jwt}` }));
  agent = await resolveTenantContext(req('/x', { bearer: TOKEN }));
});

test('the owner reads every word, says yes, and the record is bound to those words and that account', async () => {
  const made = await ask(body());
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const { decideApprovalRequest, loadApprovalRequest } = await import('../../src/lib/approval-requests');
  const { ApprovalPreview } = await import('../../src/components/approvals/ApprovalPreview');
  const page = renderToStaticMarkup(createElement(ApprovalPreview, { preview: loadApprovalRequest('tenant-copy', made.json.request_id)!.preview }));
  assert.ok(page.includes('Bake better bread — in one afternoon.'), page);

  assert.equal(decideApprovalRequest(agent, made.json.request_id, { decision: 'approve' }).status, 403, 'the agent never decides');
  const yes = decideApprovalRequest(owner, made.json.request_id, { decision: 'approve' });
  assert.equal(yes.status, 200, JSON.stringify(yes.payload));

  const { GET } = await import('../../src/app/api/launch-approvals/[approvalId]/route');
  const id = String(yes.payload.approval_id);
  const rec = (await (await GET(req(`/api/launch-approvals/${id}`, { bearer: TOKEN }), { params: Promise.resolve({ approvalId: id }) } as never)).json()) as Record<string, unknown>;
  assert.equal(rec.kind, 'copy');
  assert.equal(rec.plan_hash, `sha256:${sha(WORDS)}`);
  assert.equal(rec.location_id, 'loc_COPYTEST');
  assert.equal(rec.cap_minor, null);
  // The Onboarding dispatcher binds the account on this exact start of the stored scope.
  assert.ok(String(rec.scope).startsWith('{"location_id":"loc_COPYTEST",'), String(rec.scope));
});

test('asking again: a waiting question and a live yes are reused, a yes that ran out or was taken back is not', async () => {
  const { decideApprovalRequest } = await import('../../src/lib/approval-requests');
  const { run } = await import('../../src/lib/db');
  for (const kind of ['copy', 'publish']) {
    for (const dead of ['taken back', 'run out']) {
      // The owner had 20 days to answer, so the request outlives the yes (7 days).
      const b = body({ kind, object_key: `again-${kind}-${dead}`, expires_at: new Date(Date.now() + 20 * 86_400_000).toISOString() });
      const first = await ask(b);
      assert.equal(first.status, 201, JSON.stringify(first.json));
      assert.equal((await ask(b)).json.request_id, first.json.request_id, 'still waiting');
      const id = String(decideApprovalRequest(owner, first.json.request_id, { decision: 'approve' }).payload.approval_id);
      assert.equal((await ask(b)).json.approval_id, id, 'the yes still counts');

      const realNow = Date.now;
      if (dead === 'taken back') run('UPDATE launch_approvals SET revoked = 1 WHERE approval_id = ?', [id]);
      else Date.now = () => realNow() + 8 * 86_400_000;
      try {
        const again = await ask({ ...b, expires_at: undefined });
        assert.equal(again.status, 201, `${kind} ${dead}: ${JSON.stringify(again.json)}`);
        assert.notEqual(again.json.request_id, first.json.request_id);
        assert.equal(again.json.status, 'pending');
        assert.equal(again.json.approval_id, null);
        assert.equal((await ask({ ...b, expires_at: undefined })).json.request_id, again.json.request_id, 'the new question is asked once');
      } finally { Date.now = realNow; }
    }
  }
});

test('words that are missing, blank, cut or changed are refused, in a dry run too', async () => {
  for (const [over, error] of [
    [{ preview: undefined }, 'copy_words_mismatch'],
    [{ preview: { text: '\n' }, plan_sha256: sha('\n') }, 'copy_words_mismatch'],
    [{ preview: { text: WORDS.slice(0, 30) } }, 'copy_words_mismatch'],
    [{ preview: { text: `${WORDS}One more line.` }, dry_run: true }, 'copy_words_mismatch'],
    [{ cap_minor: 100, currency: 'USD' }, 'cap_not_allowed'],
  ] as const) {
    const res = await ask(body(over as Record<string, unknown>));
    assert.equal(res.status, 400);
    assert.equal(res.json.error, error);
  }
});

test('a long page is taken whole; every other kind keeps its limit', async () => {
  const long = 'word '.repeat(10_000);
  assert.equal((await ask(body({ preview: { text: long }, plan_sha256: sha(long), dry_run: true }))).status, 200);
  assert.equal((await ask(body({ kind: 'publish', preview: { text: long }, dry_run: true }))).json.error, 'invalid_preview');
});

test('migration 197 lets both tables store the kind, keeps rows and guards, and is safe twice', async () => {
  const { migrations } = await import('../../src/lib/db/migrations');
  const db = new Database(':memory:');
  for (const id of ['177', '179', '181', '184', '194', '195']) migrations.find((m) => m.id === id)!.up(db);
  const request = (id: string, kind: string) => db.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action,
    object_key, plan_sha256, plan_answers, title, summary, requested_by, expires_at, created_at)
    VALUES (?, 't', ?, 'l', 'a', 'o', 'h', 'kept', 'T', 'S', 'agent', '2099-01-01', '2026-01-01')`).run(id, kind);
  const approval = (id: string, kind: string) => db.prepare(`INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind,
    plan_hash, scope, expires_at, source_message_ref, created_at) VALUES (?, 't', 'o', ?, 'h', '{}', '2099-01-01', ?, '2026-01-01')`).run(id, kind, `m-${id}`);
  request('old', 'publish');
  approval('old', 'publish');
  assert.throws(() => request('early', 'copy'), /CHECK constraint/);
  assert.throws(() => approval('early', 'copy'), /CHECK constraint/);
  const rows = () => [db.prepare('SELECT * FROM approval_requests').all(), db.prepare('SELECT * FROM launch_approvals').all()];
  const before = rows();
  const mig = migrations.find((m) => m.name === 'approval_kinds_copy')!;
  mig.up(db);
  mig.up(db);
  assert.deepEqual(rows(), before);
  request('new', 'copy');
  approval('new', 'copy');
  assert.throws(() => request('bad', 'bogus'), /CHECK constraint/);
  assert.throws(() => db.prepare("DELETE FROM launch_approvals WHERE approval_id = 'new'").run(), /never deleted/);
  assert.throws(() => db.prepare("UPDATE launch_approvals SET kind = 'publish' WHERE approval_id = 'new'").run(), /immutable except revoke/);
  db.close();
});
