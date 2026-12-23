/**
 * F53FU1 — a plan_build yes carries the owner's two PLAN MODE answers.
 *
 * Node built-in test runner under tsx. DB-backed, so `./_isolated-db` is first.
 * Rows: A1 door shape, A2 storage + replay, A3 owner-visible words, A4 gate
 * scope (including relayed text never becoming the list), A5 the onboarding
 * verifier when its checkout is reachable (else the same rules, line by line).
 */
import './_isolated-db';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getDb } from '../../src/lib/db';
import { migrations } from '../../src/lib/db/migrations';
import {
  composeApprovalReminder,
  createApprovalRequest,
  decideApprovalRequest,
  loadApprovalRequest,
  type ApprovalRequest,
} from '../../src/lib/approval-requests';
import { getLaunchApproval } from '../../src/lib/launch-approvals';
import { ApprovalCard } from '../../src/components/approvals/ApprovalCard';
import type { TenantContext } from '../../src/lib/auth/tenant-context';

const HOST = 'cc.f53fu1.test';
const TENANT = 'tenant-f53fu1';
const OWNER = 'owner@client.test';
const LOCATION = 'loc_F53FU1';
const PLAN = 'f53fa11b'.padEnd(64, 'c');
const ONCE = { publish: 'DRAFT', reentry: 'ONCE' } as const;
const ALLOW = { publish: 'DRAFT', reentry: 'ALLOW-MULTIPLE' } as const;

const AGENT: TenantContext = {
  tenantId: TENANT, companyId: 'default', clientId: null, kind: 'self',
  subject: 'operator:api', host: HOST, installationId: 'install-f53fu1',
};
const OWNER_CTX: TenantContext = { ...AGENT, subject: OWNER };

let seq = 0;
function body(over: Record<string, unknown> = {}) {
  const n = ++seq;
  return {
    kind: 'plan_build', location_id: LOCATION, action: 'follow_up.draft',
    object_key: `follow-up-${n}`, plan_sha256: PLAN,
    title: 'Draft the follow-up', summary: 'Draft the follow-up for the owner to read first.',
    requested_by: 'agent', ...over,
  };
}
const create = (over: Record<string, unknown> = {}) => createApprovalRequest(AGENT, body(over));
const payloadOf = (r: { payload: Record<string, unknown> }) => r.payload as ApprovalRequest & Record<string, any>;
function decide(id: string) {
  return decideApprovalRequest(OWNER_CTX, id, { decision: 'approve' });
}
function storedAnswers(id: string): string | null {
  return (getDb().prepare('SELECT plan_answers FROM approval_requests WHERE request_id = ?').get(id) as { plan_answers: string | null }).plan_answers;
}

test.before(() => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: TENANT, companyId: 'default', kind: 'self', installationId: 'install-f53fu1', subjects: [OWNER] },
  });
  getDb();
});

test('F53FU1-A1: plan_answers is accepted only for plan_build in the exact two forms', () => {
  const once = create({ plan_answers: ONCE });
  assert.equal(once.status, 201, JSON.stringify(once.payload));
  assert.deepEqual(payloadOf(once).plan_answers, ONCE);
  assert.equal(storedAnswers(payloadOf(once).request_id), JSON.stringify(ONCE));

  const allow = create({ plan_answers: ALLOW });
  assert.equal(allow.status, 201, JSON.stringify(allow.payload));
  assert.deepEqual(payloadOf(allow).plan_answers, ALLOW);

  const refused: Array<[string, Record<string, unknown>]> = [
    ['other kind', { kind: 'publish', plan_answers: ONCE }],
    ['other kind, dry run', { kind: 'publish', dry_run: true, plan_answers: ONCE }],
    ['missing reentry', { plan_answers: { publish: 'DRAFT' } }],
    ['missing reentry, dry run', { dry_run: true, plan_answers: { publish: 'DRAFT' } }],
    ['extra key', { plan_answers: { ...ONCE, live: true } }],
    ['publish LIVE', { plan_answers: { publish: 'LIVE', reentry: 'ONCE' } }],
    ['reentry MULTIPLE', { plan_answers: { publish: 'DRAFT', reentry: 'MULTIPLE' } }],
    ['lowercase publish', { plan_answers: { publish: 'draft', reentry: 'ONCE' } }],
    ['numeric publish', { plan_answers: { publish: 7, reentry: 'ONCE' } }],
    ['null', { plan_answers: null }],
    ['string', { plan_answers: 'publish:DRAFT' }],
    ['array', { plan_answers: ['publish:DRAFT', 'reentry:ONCE'] }],
  ];
  for (const [name, over] of refused) {
    const r = create(over);
    assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.payload)}`);
    assert.equal(r.payload.error, 'invalid_plan_answers', name);
  }

  const dry = create({ dry_run: true, plan_answers: ONCE });
  assert.equal(dry.status, 200);
  assert.equal(dry.payload.accepted, true);

  const plain = create();
  assert.equal(plain.status, 201);
  assert.equal('plan_answers' in plain.payload, false, 'a request without the field keeps the old shape');
  assert.equal(storedAnswers(payloadOf(plain).request_id), null);
});

test('F53FU1-A2: answers are part of replay identity, and migration 195 is additive and idempotent', () => {
  const base = { object_key: `replay-${++seq}`, plan_sha256: PLAN };
  const once = create({ ...base, plan_answers: ONCE });
  assert.equal(once.status, 201);
  const again = create({ ...base, plan_answers: ONCE });
  assert.equal(again.status, 200);
  assert.equal(payloadOf(again).request_id, payloadOf(once).request_id);
  assert.equal(again.payload.replayed, true);

  const allow = create({ ...base, plan_answers: ALLOW });
  assert.equal(allow.status, 201);
  assert.notEqual(payloadOf(allow).request_id, payloadOf(once).request_id);

  const none = create(base);
  assert.equal(none.status, 201);
  assert.notEqual(payloadOf(none).request_id, payloadOf(once).request_id);
  const noneAgain = create(base);
  assert.equal(noneAgain.status, 200);
  assert.equal(payloadOf(noneAgain).request_id, payloadOf(none).request_id);

  const mig = migrations.find((m) => m.name === 'approval_requests_plan_answers');
  assert.ok(mig, 'migration approval_requests_plan_answers exists');
  assert.equal(mig.id, '195');
  const db = new Database(':memory:');
  for (const id of ['177', '179', '181', '184', '194']) migrations.find((m) => m.id === id)!.up(db);
  db.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
    title, summary, requested_by, expires_at, created_at)
    VALUES ('before-195', 't', 'plan_build', 'l', 'follow_up.draft', 'o', ?, 'T', 'S', 'agent', '2099-01-01', '2026-01-01')`).run(PLAN);
  const beforeCols = (db.prepare('PRAGMA table_info(approval_requests)').all() as { name: string }[]).map((c) => c.name);
  mig.up(db);
  mig.up(db);
  const afterCols = (db.prepare('PRAGMA table_info(approval_requests)').all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(afterCols.filter((c) => !beforeCols.includes(c)), ['plan_answers']);
  assert.deepEqual(
    db.prepare('SELECT request_id, kind, plan_answers FROM approval_requests').all(),
    [{ request_id: 'before-195', kind: 'plan_build', plan_answers: null }],
  );
  db.prepare(`INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
    title, summary, requested_by, expires_at, created_at, plan_answers)
    VALUES ('after-195', 't', 'plan_build', 'l', 'follow_up.draft', 'o', ?, 'T', 'S', 'agent', '2099-01-01', '2026-01-01', ?)`).run(PLAN, JSON.stringify(ALLOW));
  assert.equal((db.prepare('SELECT plan_answers FROM approval_requests WHERE request_id = ?').get('after-195') as { plan_answers: string }).plan_answers, JSON.stringify(ALLOW));
  db.close();
});

test('F53FU1-A3: the owner reads the two answers in plain words on the card and in the reminder text', () => {
  for (const [answers, reentryLine] of [
    [ONCE, 'one person can go through it once'],
    [ALLOW, 'one person can go through it more than once'],
  ] as const) {
    const made = payloadOf(create({ plan_answers: answers }));
    const loaded = loadApprovalRequest(TENANT, made.request_id)!;
    assert.deepEqual(loaded.plan_answers, answers);
    const html = renderToStaticMarkup(createElement(ApprovalCard, { item: loaded }));
    assert.match(html, /drafted only, not switched on/i);
    assert.ok(html.includes(reentryLine), html);
    const reminder = composeApprovalReminder(loaded);
    assert.match(reminder, /drafted only, not switched on/i);
    assert.ok(reminder.includes(reentryLine), reminder);
  }

  const plain = loadApprovalRequest(TENANT, payloadOf(create()).request_id)!;
  const html = renderToStaticMarkup(createElement(ApprovalCard, { item: plain }));
  assert.doesNotMatch(html, /drafted only, not switched on/i);
  assert.doesNotMatch(composeApprovalReminder(plain), /drafted only, not switched on/i);
});

function gatePayload(approvalId: string): Record<string, any> {
  const r = getLaunchApproval(TENANT, approvalId);
  assert.equal(r.status, 200, JSON.stringify(r.payload));
  return r.payload as Record<string, any>;
}

test('F53FU1-A4: the gate answers the stored answers as the scope list, and relayed text never becomes it', () => {
  const onceReq = payloadOf(create({ plan_answers: ONCE }));
  const onceDecision = decide(onceReq.request_id);
  assert.equal(onceDecision.status, 200, JSON.stringify(onceDecision.payload));
  const onceRec = gatePayload(String(onceDecision.payload.approval_id));
  assert.deepEqual(onceRec.scope, ['publish:DRAFT', 'reentry:ONCE']);
  assert.equal(onceRec.kind, 'plan_build');
  assert.equal(onceRec.location_id, LOCATION);
  assert.equal(onceRec.action, 'follow_up.draft');
  assert.equal(onceRec.object_key, onceReq.object_key);
  assert.equal(onceRec.plan_sha256, PLAN);
  assert.equal(onceRec.verification_class, 'authenticated_platform_record');

  const allowReq = payloadOf(create({ plan_answers: ALLOW }));
  const allowRec = gatePayload(String(decide(allowReq.request_id).payload.approval_id));
  assert.deepEqual(allowRec.scope, ['publish:DRAFT', 'reentry:ALLOW-MULTIPLE']);

  // A plan_build request with no stored answers: scope stays exactly as stored,
  // even when the stored scope carries relayed words naming the two answers.
  const relayReq = payloadOf(create());
  const relayScopeText = 'yes, publish:DRAFT, reentry:ONCE, please';
  const relayApprovalId = crypto.randomUUID();
  const relayScope = JSON.stringify({
    location_id: LOCATION, action: 'follow_up.draft', object_key: relayReq.object_key,
    verification_class: 'recorded_consent_not_cryptographically_sealed',
    verbatim_text: relayScopeText, sender_ref: 'sms:owner-phone', received_at: new Date().toISOString(),
  });
  getDb().prepare(`INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind, plan_hash, scope,
    expires_at, revoked, source_message_ref, created_at)
    VALUES (?, ?, ?, 'plan_build', ?, ?, ?, 0, ?, ?)`).run(
    relayApprovalId, TENANT, OWNER, `sha256:${PLAN}`, relayScope,
    new Date(Date.now() + 86_400_000).toISOString(),
    `approval-request:${relayReq.request_id}:chat:sms:owner-phone:1`, new Date().toISOString(),
  );
  const relayRec = gatePayload(relayApprovalId);
  assert.equal(typeof relayRec.scope, 'string');
  assert.equal(relayRec.scope, relayScope);
  assert.equal(JSON.parse(relayRec.scope).verbatim_text, relayScopeText);
});

function approvalRecordPath(): string | null {
  const rel = ['shared-utils', 'signature_launch_contract', 'approval_record.py'];
  const candidates = [
    process.env.OPENCLAW_ONBOARDING_ROOT && path.join(process.env.OPENCLAW_ONBOARDING_ROOT, ...rel),
    path.resolve(__dirname, '..', '..', '..', 'clones', 'openclaw-onboarding', ...rel),
    path.resolve(__dirname, '..', '..', '..', '..', 'clones', 'openclaw-onboarding', ...rel),
    path.resolve(__dirname, '..', '..', '..', 'openclaw-onboarding', ...rel),
    // The offline runner runs a copy under <build root>/offline-runs/run.X/tree.
    path.resolve(__dirname, '..', '..', '..', '..', '..', 'ultimate-funnel-ai', 'clones', 'openclaw-onboarding', ...rel),
    path.resolve(process.cwd(), 'paired-onboarding', ...rel),
    path.resolve(process.cwd(), '..', 'openclaw-onboarding', ...rel),
  ].filter((x): x is string => Boolean(x));
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/** approval_record.py's normalize_scope + subset rule, for checkouts with no onboarding clone. */
function scopeCovers(recordScope: unknown, wanted: string[]): boolean {
  const entries: string[] = [];
  if (typeof recordScope === 'string') entries.push(recordScope);
  else if (Array.isArray(recordScope)) entries.push(...recordScope.map(String));
  else return false;
  const normalized: string[] = [];
  for (const e of entries) {
    normalized.push(e.trim());
    normalized.push(...e.split(',').map((p) => p.trim()).filter(Boolean));
  }
  const have = new Set(normalized.filter(Boolean));
  return wanted.every((w) => have.has(w));
}

test('F53FU1-A5: the gate answer passes the onboarding approval check', () => {
  const req = payloadOf(create({ plan_answers: ONCE }));
  const rec = gatePayload(String(decide(req.request_id).payload.approval_id));
  const wanted = ['publish:DRAFT', 'reentry:ONCE'];
  const py = approvalRecordPath();
  if (py) {
    const script = [
      'import importlib.util, json, sys',
      'from datetime import datetime, timezone',
      'spec = importlib.util.spec_from_file_location("approval_record", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
      'rec = json.loads(sys.argv[2])',
      'out = mod.verify(rec["approval_id"], "launch_plan_build", rec["plan_sha256"],',
      '    ["publish:DRAFT", "reentry:ONCE"], client_identity=rec["approver"],',
      '    identity_kind="actor", test_only=True, record=rec, now=datetime.now(timezone.utc))',
      'print(json.dumps({"ok": out["ok"], "scope": out["scope"], "kind": out["kind"]}))',
    ].join('\n');
    const run = spawnSync('python3', ['-I', '-c', script, py, JSON.stringify(rec)], {
      encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const out = JSON.parse(run.stdout.trim().split('\n').at(-1)!) as { ok: boolean; scope: string[]; kind: string };
    assert.equal(out.ok, true);
    assert.deepEqual(out.scope, wanted);
    assert.equal(out.kind, 'launch_plan_build');
    return;
  }
  // No onboarding checkout reachable (the offline runner copies only this tree):
  // compare with approval_record.py's rules line by line instead.
  assert.equal(rec.kind, 'plan_build', 'plan_build canonicalizes to launch_plan_build');
  assert.deepEqual(rec.scope, wanted);
  assert.ok(scopeCovers(rec.scope, wanted), 'wanted scope is a subset of the record scope');
  assert.equal(rec.revoked, false);
  assert.ok(Date.parse(rec.expires_at) > Date.now());
  assert.equal(rec.approver, OWNER);
  assert.equal(rec.plan_sha256, PLAN);
});
