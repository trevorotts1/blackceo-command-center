/**
 * F2 — the Command Center accepts all NINE owner-approval kinds.
 *
 * The helper (openclaw-onboarding shared-utils/owner_approval/owner_approval.py
 * KINDS) registers a request for every kind it can ask the owner about. Before
 * this suite's fix, Command Center's REQUEST_KINDS allowed three and the
 * approval_requests table CHECK two, so six kinds (plan_build, design_board,
 * pin_rotation, stub_render, email_deploy, qc_session) were refused 400 at the
 * door and could never be minted on a client box (Skill 75 cause 2).
 *
 * Runs on the Node built-in test runner under tsx (`npm run test:unit`),
 * isolated DB via DATABASE_PATH set BEFORE any db module is imported.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { getDb } from '../../src/lib/db';
import { migrations } from '../../src/lib/db/migrations';
import { createApprovalRequest, REQUEST_KINDS } from '../../src/lib/approval-requests';
import type { TenantContext } from '../../src/lib/auth/tenant-context';

/** The helper's own tuple, verbatim from owner_approval.py KINDS. */
const HELPER_KINDS = [
  'plan_build', 'paid_asset_budget', 'publish', 'automation_write', 'design_board',
  'pin_rotation', 'stub_render', 'email_deploy', 'qc_session',
  'traffic_routing', 'paid_launch', 'report_delivery', 'copy',
] as const;

const AGENT: TenantContext = {
  tenantId: 'tenant-f2', companyId: 'default', clientId: null,
  kind: 'self', subject: 'operator:api', host: 'cc.f2.test', installationId: 'install-f2',
};
const PLAN = 'a1b2c3d4'.padEnd(64, '9');
const COPY_WORDS = 'status: APPROVED\n\nBake better bread.\n';

function body(kind: string, i: number) {
  return {
    kind, location_id: 'loc_F2TEST', action: 'register', object_key: `object-${i}`,
    plan_sha256: PLAN, title: `Approval for ${kind}`,
    summary: `Owner approval request of kind ${kind}.`, requested_by: 'agent',
    ...(kind === 'paid_asset_budget' ? { cap_minor: 2500, currency: 'USD' } : {}),
    ...(kind === 'copy' ? { plan_sha256: createHash('sha256').update(COPY_WORDS).digest('hex'), preview: { text: COPY_WORDS } } : {}),
  };
}

test('every kind the helper offers is in REQUEST_KINDS', () => {
  for (const kind of HELPER_KINDS) {
    assert.ok((REQUEST_KINDS as readonly string[]).includes(kind), `REQUEST_KINDS is missing ${kind}`);
  }
});

test('each of the nine kinds registers a request and gets 201', () => {
  getDb();
  HELPER_KINDS.forEach((kind, i) => {
    const res = createApprovalRequest(AGENT, body(kind, i));
    assert.equal(res.status, 201, `${kind} was refused: ${JSON.stringify(res.payload)}`);
    assert.equal(res.payload.kind, kind);
    assert.equal(res.payload.status, 'pending');
  });
});

test('the approval_requests table accepts all nine kinds after the new migration', () => {
  const db = new Database(':memory:');
  // Build both tables exactly as they stand at migration 181 (the unit's stated
  // starting point); on a real box 177 and 179 always precede 184.
  migrations.find((m) => m.id === '177')!.up(db);
  migrations.find((m) => m.id === '179')!.up(db);
  migrations.find((m) => m.id === '181')!.up(db);
  const at181 = (db.prepare("SELECT sql FROM sqlite_master WHERE name='approval_requests'").get() as { sql: string }).sql;
  assert.ok(!at181.includes("'stub_render'"), 'a database at 181 must not yet know the six new kinds');
  const mig = migrations.find((m) => m.name === 'approval_kinds_helper_nine');
  assert.ok(mig, 'this suite assumes migration approval_kinds_helper_nine exists');
  mig.up(db);
  assert.doesNotThrow(() => mig.up(db), 'a re-run must be a no-op');
  const funnelKinds = migrations.find((m) => m.name === 'approval_kinds_funnel_three');
  assert.ok(funnelKinds, 'this suite assumes migration approval_kinds_funnel_three exists');
  funnelKinds.up(db);
  assert.doesNotThrow(() => funnelKinds.up(db), 'a re-run must be a no-op');
  migrations.find((m) => m.name === 'approval_kinds_copy')!.up(db);
  db.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key,
    plan_sha256, title, summary, requested_by, expires_at, created_at)
    VALUES ('keep-me','t','publish','l','a','o',?,'T','S','agent','2099-01-01','2026-01-01')`).run(PLAN);
  HELPER_KINDS.forEach((kind, i) => {
    assert.doesNotThrow(() => db.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind,
      location_id, action, object_key, plan_sha256, title, summary, requested_by, expires_at, created_at)
      VALUES (?, 't', ?, 'l', 'a', 'o', ?, 'T', 'S', 'agent', '2099-01-01', '2026-01-01')`)
      .run(`r-${i}`, kind, PLAN), `table refused kind ${kind}`);
  });
  assert.throws(() => db.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind,
    location_id, action, object_key, plan_sha256, title, summary, requested_by, expires_at, created_at)
    VALUES ('bad','t','bogus','l','a','o',?,'T','S','agent','2099-01-01','2026-01-01')`).run(PLAN),
    'still must refuse an unknown kind');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM approval_requests WHERE request_id='keep-me'").get() as { n: number }).n, 1);
  db.close();
});

test('launch_approvals accepts all nine kinds after the new migration, guards intact', () => {
  const db = new Database(':memory:');
  migrations.find((m) => m.id === '177')!.up(db);
  migrations.find((m) => m.id === '179')!.up(db);
  const at177 = (db.prepare("SELECT sql FROM sqlite_master WHERE name='launch_approvals'").get() as { sql: string }).sql;
  assert.ok(!at177.includes("'qc_session'"), 'a database at 177 must not yet know qc_session');
  const mig = migrations.find((m) => m.name === 'approval_kinds_helper_nine');
  assert.ok(mig, 'this suite assumes migration approval_kinds_helper_nine exists');
  mig.up(db);
  const funnelKinds = migrations.find((m) => m.name === 'approval_kinds_funnel_three');
  assert.ok(funnelKinds, 'this suite assumes migration approval_kinds_funnel_three exists');
  funnelKinds.up(db);
  migrations.find((m) => m.name === 'approval_kinds_copy')!.up(db);
  HELPER_KINDS.forEach((kind, i) => {
    assert.doesNotThrow(() => db.prepare(`INSERT INTO launch_approvals (approval_id, tenant_id,
      client_identity_ref, kind, plan_hash, scope, expires_at, source_message_ref, created_at)
      VALUES (?, 't', 'owner@client.test', ?, ?, '{}', '2099-01-01', ?, '2026-01-01')`)
      .run(`a-${i}`, kind, PLAN, `m-${i}`), `launch_approvals refused kind ${kind}`);
  });
  // The no-delete and revoke-only guards survive the rebuild.
  assert.throws(() => db.prepare("DELETE FROM launch_approvals WHERE approval_id='a-0'").run(), /never deleted/);
  assert.throws(() => db.prepare("UPDATE launch_approvals SET scope='{\"x\":1}' WHERE approval_id='a-0'").run(), /immutable except revoke/);
  db.close();
});
