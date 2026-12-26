/**
 * task-199 — durable tenant-scoped interview returning-user fix (unit matrix).
 *
 * Exercises the shared evaluator through the real state / gate-status routes,
 * the new completion-evidence module and the explicit owner recovery route.
 * Uses an isolated DB and temp workspace; synthetic fixtures only.
 */
import './_isolated-db';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';

const host = 'returning-evidence.example';
const origin = 'https://' + host;
const reg = {
  kind: 'self', tenantId: 'returning-tenant', companyId: 'returning-company',
  installationId: 'returning-install', issuer: 'https://returning-access.example',
  audience: 'returning-aud', subjects: ['owner@returning.example'],
} as const;
const scope = { tenantId: reg.tenantId, companyId: reg.companyId, installationId: reg.installationId };

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'returning-evidence-ws-'));
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'returning-evidence-home-'));
Object.assign(process.env, {
  HOME: sandboxHome,
  OPENCLAW_ROOT: path.join(sandboxHome, '.openclaw'),
  MC_TENANT_REGISTRY_JSON: JSON.stringify({ [host]: reg }),
  OPENCLAW_OWNER_CHAT_ID: '15550001111',
  OPENCLAW_WORKSPACE_ROOT: workspace,
  OPENCLAW_SKILL23_SCRIPTS: workspace,
  MC_API_TOKEN: 'returning-fixture-api-token',
  MC_TENANT_SESSION_SECRET: 'returning-fixture-session-secret',
  MC_CSRF_COOKIE_SECRET: 'returning-fixture-csrf-secret',
  MC_INTERVIEW_COOKIE_SECRET: 'returning-fixture-interview-secret',
  REQUIRE_CF_ACCESS: 'false', DEMO_MODE: 'false', DISABLE_CRON: '1', DISABLE_BRIDGE_BOOTSTRAP: '1',
});

const statePath = path.join(workspace, '.workforce-build-state.json');
const discovery = path.join(workspace, 'company-discovery');
const receiptPath = path.join(discovery, 'interview-completion-receipt.json');
const latchPath = path.join(workspace, '.interview-complete-latch.json');
const ownerSubject = 'invited-owner:' + createHash('sha256').update('15550001111').digest('hex');

function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

const legacyState = {
  companyName: 'Returning Co', interviewComplete: true,
  interviewCompletedAt: '2026-06-14T05:07:26Z', interviewQc: { status: 'pass' },
  departments: [{ name: 'operations' }, { name: 'sales' }],
  interviewProgress: { lastQuestionNumber: 9, questionCountPlanned: 9, status: 'answers-harvested-complete' },
};

let stateGET: any, gateGET: any, recoveryPOST: any, getDb: any, closeDb: any;
let signTenantGrant: any, signCsrfToken: any, cookieNames: any;
let evidenceMod: any, evaluatorMod: any;
let sessionToken = '';
let ownerSessionToken = '';
let csrfToken = '';

test.before(async () => {
  const db = await import('../../src/lib/db');
  getDb = db.getDb; closeDb = db.closeDb;
  getDb(); // runs migrations including 198
  const tenant = await import('../../src/lib/auth/tenant-context');
  signTenantGrant = tenant.signTenantGrant;
  const csrf = await import('../../src/lib/csrf-protection');
  signCsrfToken = csrf.signCsrfToken; cookieNames = csrf;
  stateGET = (await import('../../src/app/api/interview/state/route')).GET;
  gateGET = (await import('../../src/app/api/interview/gate-status/route')).GET;
  recoveryPOST = (await import('../../src/app/api/interview/completion-recovery/route')).POST;
  evidenceMod = await import('../../src/lib/interview/completion-evidence');
  evaluatorMod = await import('../../src/lib/interview/completion-evaluator');
  sessionToken = await signTenantGrant({
    purpose: 'session', ...reg, host, subject: ownerSubject,
    exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'returning-fixture-nonce',
  });
  // #1117: the interview recovery route is an owner-session path. Only a
  // signed owner-kind session may record the legacy-unbound attestation.
  ownerSessionToken = await signTenantGrant({
    purpose: 'session', sessionKind: 'owner', ...reg, host, subject: ownerSubject,
    exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'returning-owner-fixture-nonce',
  });
  csrfToken = (await signCsrfToken()).value;
});

test.after(() => { try { closeDb(); } catch { /* */ } try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* */ } });

function reset(): void {
  for (const f of [statePath, receiptPath, latchPath]) { try { fs.rmSync(f, { force: true }); } catch { /* */ } }
  const db = getDb();
  db.prepare('DELETE FROM interview_completion_evidence').run();
  db.prepare('DELETE FROM interview_prior_completion_declarations').run();
}
function writeState(value: any): void { fs.writeFileSync(statePath, JSON.stringify(value)); }
function writeReceipt(value: any): void { fs.mkdirSync(discovery, { recursive: true }); fs.writeFileSync(receiptPath, JSON.stringify(value)); }
function writeLatch(value: any): void { fs.writeFileSync(latchPath, JSON.stringify(value)); }
function evidenceRows(): any[] { return getDb().prepare('SELECT * FROM interview_completion_evidence').all() as any[]; }
function getReq(pathname: string, headers: Record<string, string> = {}) {
  return new NextRequest(origin + pathname, { headers: { host, cookie: `mc_tenant_session=${sessionToken}`, ...headers } });
}

test('fresh and in-progress users stay locked; no evidence is invented', async () => {
  reset();
  const s = await stateGET(getReq('/api/interview/state'));
  assert.equal(s.status, 200);
  const sb = await s.json();
  assert.equal(sb.ok, true); assert.equal(sb.interviewComplete, false);
  assert.equal(sb.completionStatus, 'incomplete'); assert.equal(sb.completionSource, 'none');
  assert.deepEqual(evidenceRows(), []);
  const g = await gateGET(getReq('/api/interview/gate-status'));
  assert.equal(g.status, 200); assert.equal((await g.json()).interviewComplete, false);
  writeState({ interviewComplete: false, interviewProgress: { lastQuestionNumber: 3 }, departments: [] });
  const s2 = await stateGET(getReq('/api/interview/state'));
  const sb2 = await s2.json();
  assert.equal(sb2.interviewComplete, false); assert.equal(sb2.completionStatus, 'incomplete');
  assert.deepEqual(evidenceRows(), []);
});

test('a completed legacy build-state records tenant-scoped evidence; deleting state still reports complete', async () => {
  reset(); writeState(legacyState);
  const s = await stateGET(getReq('/api/interview/state'));
  assert.equal(s.status, 200);
  const sb = await s.json();
  assert.equal(sb.interviewComplete, true);
  assert.equal(sb.completionStatus, 'complete');
  assert.equal(sb.completionSource, 'build-state');
  const rows = evidenceRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tenant_id, scope.tenantId); assert.equal(rows[0].company_id, scope.companyId);
  assert.equal(rows[0].installation_id, scope.installationId);
  assert.equal(rows[0].evidence_kind, 'build-state');
  assert.equal(rows[0].evidence_sha256, sha(JSON.stringify(legacyState)));
  assert.equal(rows[0].recorded_by, ownerSubject);
  assert.match(rows[0].evidence_ref, /^build-state:interviewComplete:true:sha256:/);

  const g = await gateGET(getReq('/api/interview/gate-status'));
  const gb = await g.json();
  assert.equal(gb.interviewComplete, true); assert.equal(gb.status, 'COMPLETE');
  assert.equal(gb.completionSource, 'build-state');

  // gate-status may have written the latch from the live state; remove both so
  // the next read proves durable evidence alone survives a lost workspace.
  fs.rmSync(statePath); fs.rmSync(latchPath, { force: true });
  const s2 = await stateGET(getReq('/api/interview/state'));
  assert.equal(s2.status, 200);
  const sb2 = await s2.json();
  assert.equal(sb2.interviewComplete, true, 'durable evidence survives missing state');
  assert.equal(sb2.completionStatus, 'complete');
  assert.equal(sb2.completionEvidenceRecovered, true);
  assert.equal(sb2.completionSource, 'build-state');
  assert.equal(sb2.progress.percent, 100);
  assert.equal((await gateGET(getReq('/api/interview/gate-status')).then(r => r.json())).interviewComplete, true);
  await stateGET(getReq('/api/interview/state'));
  assert.equal(evidenceRows().length, 1, 'evidence is first-write-wins');
});

test('receipt-only and latch-only completion are honoured by BOTH state and gate-status, and record evidence', async () => {
  reset(); writeReceipt({ version: 1, when: '2026-11-01T12:00:00Z', how: 'web', qualityVerdict: 'pass', companyName: 'Returning Co', evidence: {} });
  let s = await stateGET(getReq('/api/interview/state'));
  let sb = await s.json();
  assert.equal(sb.interviewComplete, true); assert.equal(sb.completionSource, 'completion-receipt');
  assert.equal(evidenceRows()[0].evidence_kind, 'completion-receipt');
  let gb = await gateGET(getReq('/api/interview/gate-status')).then(r => r.json());
  assert.equal(gb.interviewComplete, true); assert.equal(gb.completionSource, 'completion-receipt');
  reset(); writeLatch({ interviewComplete: true, interviewCompletedAt: '2026-06-14T05:07:26Z', latchedAt: '2026-11-02T12:11:41.540Z' });
  s = await stateGET(getReq('/api/interview/state'));
  sb = await s.json();
  assert.equal(sb.interviewComplete, true); assert.equal(sb.completionSource, 'complete-latch');
  assert.equal(evidenceRows()[0].evidence_kind, 'complete-latch');
  gb = await gateGET(getReq('/api/interview/gate-status')).then(r => r.json());
  assert.equal(gb.interviewComplete, true);
});

test('mismatched top-level state and the personal-legacy nested verification never auto-adopt', async () => {
  reset();
  writeState({ ...legacyState, tenantId: 'foreign-tenant', companyId: 'foreign-company', installationId: 'foreign-install' });
  let sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.interviewComplete, false); assert.equal(sb.completionStateIdentity, 'mismatched');
  assert.equal(evidenceRows().length, 0, 'mismatched state never writes evidence');
  // exact personal-state shape: unstamped top level + self/default/local nested block
  reset();
  writeState({ ...legacyState, commandCenterTenantVerification: { tenantId: 'self', companyId: 'default', installationId: 'local', host: 'trevor.zerohumanworkforce.com', ready: true } });
  sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.interviewComplete, false);
  assert.equal(sb.completionStateIdentity, 'legacy-unbound');
  assert.equal(evidenceRows().length, 0);
});

test('evidence for another tenant triple is invisible and cannot open this tenant', async () => {
  reset();
  const other = { tenantId: 'other-tenant', companyId: 'other-company', installationId: 'other-install' };
  evidenceMod.recordCompletionEvidence(other, { evidenceKind: 'build-state', evidenceSha256: 'a'.repeat(64), evidenceRef: 'foreign:evidence', recordedBy: 'foreign' });
  const sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.interviewComplete, false);
  assert.equal(evidenceRows().length, 1);
  assert.equal(evidenceMod.completionEvidence(scope), null);
  assert.notEqual(evidenceMod.completionEvidence(other), null);
});

test('unreadable build-state is 503 retryable, not 200 not-complete; a later good read recovers', async () => {
  reset(); fs.writeFileSync(statePath, 'not-json-at-all');
  const s = await stateGET(getReq('/api/interview/state'));
  assert.equal(s.status, 503);
  const sb = await s.json();
  assert.equal(sb.error, 'completion_state_unavailable'); assert.equal(sb.retryable, true);
  const g = await gateGET(getReq('/api/interview/gate-status'));
  assert.equal(g.status, 503); assert.equal((await g.json()).retryable, true);
  assert.equal(evidenceRows().length, 0);
  writeState(legacyState);
  const s2 = await stateGET(getReq('/api/interview/state'));
  assert.equal(s2.status, 200);
  assert.equal((await s2.json()).interviewComplete, true);
  // corrupt it again: durable evidence now answers rather than 503
  fs.writeFileSync(statePath, 'not-json-at-all');
  const s3 = await stateGET(getReq('/api/interview/state'));
  assert.equal(s3.status, 200);
  assert.equal((await s3.json()).interviewComplete, true);
});

test('prior-completion declaration remains shell-only: priorCompletionDeclared true, interviewComplete false', async () => {
  reset(); writeState({ interviewComplete: false, interviewQc: { status: 'pending' } });
  getDb().prepare(`INSERT INTO interview_prior_completion_declarations (tenant_id,company_id,installation_id,declared_by,declared_at,source) VALUES (?,?,?,?,?,'owner-self-attestation')`)
    .run(scope.tenantId, scope.companyId, scope.installationId, 'operator:test', new Date().toISOString());
  const sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.priorCompletionDeclared, true); assert.equal(sb.interviewComplete, false);
  const gb = await gateGET(getReq('/api/interview/gate-status')).then(r => r.json());
  assert.equal(gb.priorCompletionDeclared, true); assert.equal(gb.interviewComplete, false);
  assert.deepEqual(evidenceRows(), []);
});

test('explicit owner-session recovery: owner-only, precondition, digest match, one record, state/gate open', async () => {
  reset();
  const legacyUnbound = {
    ...legacyState,
    commandCenterTenantVerification: { tenantId: 'self', companyId: 'default', installationId: 'local', host: 'trevor.zerohumanworkforce.com' },
  };
  const evidenceSha = sha(JSON.stringify(legacyUnbound));
  const csrfCookie = `mc_tenant_session=${ownerSessionToken}; mc_csrf_token=${csrfToken}`;
  const post = (headers: Record<string, string> = {}, body: any = { confirmed: true, evidenceSha256: evidenceSha, evidenceRef: 'legacy:blackceo:2026-06-14' }, includeCsrf = true) =>
    recoveryPOST(new NextRequest(origin + '/api/interview/completion-recovery', {
      method: 'POST',
      headers: { host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
        cookie: includeCsrf ? csrfCookie : `mc_tenant_session=${ownerSessionToken}`, ...headers },
      body: JSON.stringify(body),
    }));

  // Fresh/incomplete owner cannot use this route as a blanket completion flag.
  writeState({ interviewComplete: false, interviewProgress: { lastQuestionNumber: 1 } });
  const fresh = await post();
  assert.equal(fresh.status, 409);
  assert.equal((await fresh.json()).error, 'recovery_precondition_unmet');

  writeState(legacyUnbound);
  // #1117 signed session kinds: interview sessions derive the same subject as
  // the owner, but they are NOT the owner session. Neither an interview session
  // nor a legacy (unclassified) same-subject session may use this owner path.
  const interviewToken = await signTenantGrant({
    purpose: 'session', sessionKind: 'interview', ...reg, host, subject: ownerSubject,
    exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'returning-fixture-interview-nonce',
  });
  for (const [label, token] of [['interview', interviewToken], ['legacy', sessionToken]] as const) {
    const denied = await recoveryPOST(new NextRequest(origin + '/api/interview/completion-recovery', {
      method: 'POST',
      headers: { host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
        cookie: `mc_tenant_session=${token}; mc_csrf_token=${csrfToken}` },
      body: JSON.stringify({ confirmed: true, evidenceSha256: evidenceSha, evidenceRef: 'legacy:blackceo:2026-06-14' }),
    }));
    assert.equal(denied.status, 403, `${label} same-subject session must not recover`);
    assert.equal((await denied.json()).error, 'owner_only');
  }
  assert.equal(evidenceRows().length, 0, 'refused session kinds wrote no evidence');
  const before = fs.readFileSync(statePath, 'utf8');
  const failure = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(failure.interviewComplete, false);
  assert.equal(failure.completionRecoveryAvailable, true);
  assert.equal(failure.completionRecoveryEvidenceSha256, evidenceSha);

  assert.equal((await post({}, undefined as any, false)).status, 403);
  assert.equal((await post({ origin: 'https://foreign.example' })).status, 403);
  assert.equal((await post({ origin: 'http://' + host })).status, 403);
  const noSession = await recoveryPOST(new NextRequest(origin + '/api/interview/completion-recovery', {
    method: 'POST', headers: { host, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true, evidenceSha256: evidenceSha, evidenceRef: 'x' }),
  }));
  assert.equal(noSession.status, 403);
  assert.equal((await post({}, { confirmed: true, evidenceSha256: evidenceSha, evidenceRef: 'x', tenantId: 'other' })).status, 400);
  assert.equal((await post({}, { confirmed: true, evidenceSha256: 'no', evidenceRef: 'x' })).status, 400);
  assert.equal((await post({}, { confirmed: false, evidenceSha256: evidenceSha, evidenceRef: 'x' })).status, 400);
  const wrongDigest = await post({}, { confirmed: true, evidenceSha256: 'a'.repeat(64), evidenceRef: 'wrong' });
  assert.equal(wrongDigest.status, 409);
  assert.equal((await wrongDigest.json()).error, 'evidence_digest_mismatch');
  // A same-tenant non-owner session is not the owner and must be refused.
  const otherToken = await signTenantGrant({ purpose: 'session', sessionKind: 'owner', ...reg, host, subject: 'invited-owner:' + sha('other-chat'),
    exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'returning-other-nonce' });
  const nonOwner = await post({ cookie: `mc_tenant_session=${otherToken}; mc_csrf_token=${csrfToken}` });
  assert.equal(nonOwner.status, 403);
  assert.equal((await nonOwner.json()).error, 'owner_only');
  assert.equal(evidenceRows().length, 0);

  const ok = await post();
  assert.equal(ok.status, 200);
  const okb = await ok.json();
  assert.equal(okb.recorded, true);
  assert.equal(okb.evidence.evidenceKind, 'owner-recovery');
  assert.equal(okb.evidence.evidenceSha256, evidenceSha);
  assert.equal(okb.evidence.recordedBy, ownerSubject);
  const rows = evidenceRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tenant_id, scope.tenantId); assert.equal(rows[0].company_id, scope.companyId); assert.equal(rows[0].installation_id, scope.installationId);

  const sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.interviewComplete, true);
  assert.equal(sb.completionSource, 'owner-recovery');
  assert.equal(sb.completionRecoveryAvailable, false);
  const gb = await gateGET(getReq('/api/interview/gate-status')).then(r => r.json());
  assert.equal(gb.interviewComplete, true);
  assert.equal(fs.readFileSync(statePath, 'utf8'), before, 'recovery never rewrites the source state');

  const again = await post();
  const againBody = await again.json();
  assert.equal(again.status, 200); assert.equal(againBody.recorded, false); assert.equal(againBody.alreadyRecorded, true);
  assert.equal(evidenceRows().length, 1);
});
test('readBuildStateOutcome distinguishes absent from unreadable', async () => {
  reset();
  const seam = await import('../../src/lib/interview/seam');
  assert.equal(seam.readBuildStateOutcome().outcome, 'absent');
  fs.writeFileSync(statePath, '{');
  assert.equal(seam.readBuildStateOutcome().outcome, 'unreadable');
  writeState({ interviewComplete: true });
  assert.equal(seam.readBuildStateOutcome().outcome, 'ok');
});

test('evidence-store outage is 503 retryable from state and gate-status, never 200 incomplete; recreated table recovers', async () => {
  reset();
  getDb().exec('DROP TABLE interview_completion_evidence');
  const s = await stateGET(getReq('/api/interview/state'));
  assert.equal(s.status, 503);
  const sb = await s.json();
  assert.equal(sb.error, 'completion_state_unavailable'); assert.equal(sb.retryable, true);
  const g = await gateGET(getReq('/api/interview/gate-status'));
  assert.equal(g.status, 503); assert.equal((await g.json()).retryable, true);
  const migrations = (await import('../../src/lib/db/migrations')).migrations as any[];
  const m198 = migrations.find((m) => m.id === '198'); assert.ok(m198);
  m198.up(getDb());
  const s2 = await stateGET(getReq('/api/interview/state'));
  assert.equal(s2.status, 200);
  assert.equal((await s2.json()).interviewComplete, false);
});

test('prior-completion-store outage is 503 retryable, not an absent declaration', async () => {
  reset();
  getDb().exec('DROP TABLE interview_prior_completion_declarations');
  const s = await stateGET(getReq('/api/interview/state'));
  assert.equal(s.status, 503);
  assert.equal((await s.json()).retryable, true);
  const g = await gateGET(getReq('/api/interview/gate-status'));
  assert.equal(g.status, 503); assert.equal((await g.json()).retryable, true);
  const migrations = (await import('../../src/lib/db/migrations')).migrations as any[];
  const m162 = migrations.find((m) => m.id === '162'); assert.ok(m162);
  m162.up(getDb());
  const s2 = await stateGET(getReq('/api/interview/state'));
  assert.equal(s2.status, 200);
});

test('top-level-scoped state is not invalidated by a stale nested legacy verification block', async () => {
  reset();
  writeState({
    ...legacyState,
    tenantId: scope.tenantId, companyId: scope.companyId, installationId: scope.installationId,
    commandCenterTenantVerification: { tenantId: 'self', companyId: 'default', installationId: 'local', host: 'trevor.zerohumanworkforce.com' },
  });
  const sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.interviewComplete, true);
  assert.equal(sb.completionStateIdentity, 'scoped');
  assert.equal(evidenceRows().length, 1);
  const gb = await gateGET(getReq('/api/interview/gate-status')).then(r => r.json());
  assert.equal(gb.interviewComplete, true);
});

test('gate-status does not report COMPLETE or admit placeholder from a mismatched state', async () => {
  reset();
  writeState({
    ...legacyState,
    tenantId: 'foreign-tenant', companyId: 'foreign-company', installationId: 'foreign-install',
    companyMode: 'standard-placeholder', standardPlaceholder: { status: 'active' },
  });
  const gb = await gateGET(getReq('/api/interview/gate-status')).then(r => r.json());
  assert.equal(gb.interviewComplete, false);
  assert.equal(gb.completionStateIdentity, 'mismatched');
  assert.notEqual(gb.status, 'COMPLETE');
  assert.equal(gb.standardPlaceholder, false);
  assert.equal(gb.standardReady, false);
  const sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.interviewComplete, false);
  assert.equal(sb.standardPlaceholder, false);
  // The intentional placeholder admission still works for a non-blocked state.
  reset();
  writeState({ interviewComplete: false, companyMode: 'standard-placeholder', standardPlaceholder: { status: 'active' } });
  const positive = await gateGET(getReq('/api/interview/gate-status')).then(r => r.json());
  assert.equal(positive.standardPlaceholder, true);
  assert.equal(positive.interviewComplete, false);
  assert.notEqual(positive.status, 'COMPLETE');
});

test('completion-recovery refuses a client-kind tenant (self owner only)', async () => {
  reset();
  const originalRegistry = process.env.MC_TENANT_REGISTRY_JSON;
  try {
    const { createClient } = await import('../../src/lib/clients');
    const client = createClient({ name: 'Recovery Client', gateway_url: 'ws://127.0.0.1:1' });
    const clientHost = 'recovery-client.example';
    process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
      [clientHost]: { tenantId: 'recovery-client-tenant', companyId: 'recovery-client-company', installationId: 'recovery-client-install', clientId: client.id, kind: 'client' },
    });
    const res = await recoveryPOST(new NextRequest('https://' + clientHost + '/api/interview/completion-recovery', {
      method: 'POST',
      headers: { host: clientHost, origin: 'https://' + clientHost, 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', authorization: 'Bearer ' + process.env.MC_API_TOKEN,
        cookie: 'mc_csrf_token=' + csrfToken },
      body: JSON.stringify({ confirmed: true, evidenceSha256: 'a'.repeat(64), evidenceRef: 'x' }),
    }));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'self_owner_required');
  } finally {
    process.env.MC_TENANT_REGISTRY_JSON = originalRegistry;
  }
});

test('in-app restore action: only a completed legacy-unbound state offers the exact digest; fresh/mismatch/incomplete do not', async () => {
  reset();
  const banner = await import('../../src/components/interview/InterviewBypassBanner.tsx');
  assert.equal(banner.recoveryEvidenceFromState({ completionRecoveryAvailable: true, completionRecoveryEvidenceSha256: 'a'.repeat(64) }), 'a'.repeat(64));
  assert.equal(banner.recoveryEvidenceFromState({ completionRecoveryAvailable: true, completionRecoveryEvidenceSha256: 'not-a-sha' }), null);
  assert.equal(banner.recoveryEvidenceFromState({ completionRecoveryAvailable: false, completionRecoveryEvidenceSha256: 'a'.repeat(64) }), null);
  assert.equal(banner.recoveryEvidenceFromState(null), null);

  // fresh
  let sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.completionRecoveryAvailable, false);

  // legacy-unbound but incomplete: not a restore candidate
  writeState({ interviewComplete: false, commandCenterTenantVerification: { tenantId: 'self', companyId: 'default', installationId: 'local', host: 'trevor.zerohumanworkforce.com' } });
  sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.completionRecoveryAvailable, false);

  // mismatched completed state: never a restore candidate (wrong tenant)
  writeState({ ...legacyState, tenantId: 'foreign-tenant', companyId: 'foreign-company', installationId: 'foreign-install' });
  sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.completionRecoveryAvailable, false);

  // completed legacy-unbound: the one eligible case, with sha256(JSON.stringify(state))
  const legacyUnbound = { ...legacyState, commandCenterTenantVerification: { tenantId: 'self', companyId: 'default', installationId: 'local', host: 'trevor.zerohumanworkforce.com' } };
  writeState(legacyUnbound);
  sb = await stateGET(getReq('/api/interview/state')).then(r => r.json());
  assert.equal(sb.interviewComplete, false);
  assert.equal(sb.completionRecoveryAvailable, true);
  assert.equal(sb.completionRecoveryEvidenceSha256, sha(JSON.stringify(legacyUnbound)));
  assert.equal(banner.recoveryEvidenceFromState(sb), sha(JSON.stringify(legacyUnbound)));
  assert.equal(evidenceRows().length, 0, 'eligibility alone never records evidence');

  const source = fs.readFileSync(path.join(process.cwd(), 'src/components/interview/InterviewBypassBanner.tsx'), 'utf8');
  assert.match(source, /Restore my interview/);
  assert.match(source, /\/api\/interview\/completion-recovery/);
  assert.match(source, /confirmed: true/);
});


test('completion-recovery fails closed when the live owner preflight no longer resolves', async () => {
  reset();
  writeState({ ...legacyState, commandCenterTenantVerification: { tenantId: 'self', companyId: 'default', installationId: 'local', host: 'trevor.zerohumanworkforce.com' } });
  const evidenceSha = sha(JSON.stringify(JSON.parse(fs.readFileSync(statePath, 'utf8'))));
  const csrfToken = (await signCsrfToken()).value;
  const saved = process.env.OPENCLAW_OWNER_CHAT_ID;
  try {
    delete process.env.OPENCLAW_OWNER_CHAT_ID;
    const res = await recoveryPOST(new NextRequest(origin + '/api/interview/completion-recovery', {
      method: 'POST',
      headers: { host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
        cookie: `mc_tenant_session=${ownerSessionToken}; mc_csrf_token=${csrfToken}` },
      body: JSON.stringify({ confirmed: true, evidenceSha256: evidenceSha, evidenceRef: 'legacy:blackceo:2026-06-14' }),
    }));
    assert.equal(res.status, 403, 'revoked owner preflight must refuse the owner-kind session');
    assert.equal((await res.json()).error, 'owner_only');
    assert.equal(evidenceRows().length, 0, 'no evidence written without a live owner preflight');
  } finally {
    process.env.OPENCLAW_OWNER_CHAT_ID = saved;
  }
});
