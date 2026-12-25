import '../../_isolated-db';
/**
 * B33 — owner-mapping wiring: POST must fail closed (503) for an operator-owned
 * box without a valid mapping, succeed with the scoped mapping, and PATCH must
 * refuse renewal after the mapping disappears. Mirrors the 2026-12-25 incident.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { getDb, run, queryOne } from '../../../../src/lib/db';
import { POST, PATCH } from '../../../../src/app/api/auth/owner-session/route';
import { signTenantGrant } from '../../../../src/lib/auth/tenant-context';
import { signCsrfToken, CSRF_COOKIE_NAME } from '../../../../src/lib/csrf-protection';
import {
  OWNER_LOGIN_PURPOSE, OWNER_LOGIN_TTL_SECONDS, ownerSubjectForChatId,
} from '../../../../src/lib/auth/owner-login';
import {
  buildOwnerMapping, ownerLoginPreflight, ownerMappingPath, writeOwnerMapping,
} from '../../../../src/lib/auth/owner-mapping';

const HOST = 'owner-mapping-route.example';
const ORIGIN = 'https://' + HOST;
const OPERATOR_ID = '5252140759';
const OWNER_EMAIL = 'owner@example.test';
const REGISTRATION = {
  tenantId: 'omr-tenant', companyId: 'omr-company', installationId: 'omr-install',
  kind: 'self' as const, subjects: [OWNER_EMAIL], allowedEmails: [OWNER_EMAIL],
};
const OWNER_SUBJECT = ownerSubjectForChatId(OPERATOR_ID);

const root = process.env.CC_TEST_FIXTURE_ROOT!;
const workspace = path.join(root, 'owner-mapping-wiring-workspace');
fs.mkdirSync(workspace, { recursive: true });
Object.assign(process.env, {
  OPENCLAW_WORKSPACE_ROOT: workspace,
  OPENCLAW_OWNER_CHAT_ID: OPERATOR_ID,
  CC_PUBLIC_URL: ORIGIN,
  MC_TENANT_SESSION_SECRET: 'owner-mapping-wiring-signing',
  MC_TENANT_ID: REGISTRATION.tenantId,
  MC_COMPANY_ID: REGISTRATION.companyId,
  MC_INSTALLATION_ID: REGISTRATION.installationId,
  MC_TENANT_REGISTRY_JSON: JSON.stringify({ [HOST]: REGISTRATION }),
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
});

getDb();
run(`CREATE TABLE IF NOT EXISTS hq_owner_login_uses (
  nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER NOT NULL)
`);

const now = () => Math.floor(Date.now() / 1000);
async function ticket() {
  return signTenantGrant({
    purpose: OWNER_LOGIN_PURPOSE, tenantId: REGISTRATION.tenantId, companyId: REGISTRATION.companyId,
    installationId: REGISTRATION.installationId, host: HOST, subject: OWNER_SUBJECT,
    exp: now() + OWNER_LOGIN_TTL_SECONDS, nonce: randomUUID(),
  });
}
async function antiForgeryCookie() {
  const { value } = await signCsrfToken();
  return CSRF_COOKIE_NAME + '=' + value;
}
function redeem(token: string, cookie: string) {
  return POST(new NextRequest(ORIGIN + '/api/auth/owner-session', {
    method: 'POST',
    headers: { host: HOST, origin: ORIGIN, 'content-type': 'application/json', cookie },
    body: JSON.stringify({ ticket: token }),
  }));
}

test('operator-owned box + no mapping: preflight blocked; POST is 503 owner_mapping_unavailable (does not consume)', async () => {
  assert.equal(ownerLoginPreflight(HOST).ok, false);
  const t = await ticket();
  const res = await redeem(t, await antiForgeryCookie());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'owner_mapping_unavailable' });
  assert.equal(queryOne('SELECT 1 AS x FROM hq_owner_login_uses') ?? null, null);
});

test('after writeOwnerMapping: POST redeems 200 and the session verifies', async () => {
  writeOwnerMapping(buildOwnerMapping({ host: HOST, ownerEmail: OWNER_EMAIL, at: '2026-12-25T16:00:00.000Z' }));
  assert.equal(ownerLoginPreflight(HOST).ok, true);
  const res = await redeem(await ticket(), await antiForgeryCookie());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.redirectTo, '/hq');
  assert.equal(body.subject, OWNER_SUBJECT);
  assert.match(res.headers.get('set-cookie') || '', /mc_tenant_session=/);
});

test('PATCH renews with the mapping present, then refuses after the mapping file is removed', async () => {
  // The previous test left one live cookie; mint a fresh session via POST for this test.
  const res = await redeem(await ticket(), await antiForgeryCookie());
  assert.equal(res.status, 200);
  const sessionCookie = (res.headers.get('set-cookie') || '').split(';')[0];
  const csrf = await antiForgeryCookie();
  const patch = () => PATCH(new NextRequest(ORIGIN + '/api/auth/owner-session', {
    method: 'PATCH', headers: { host: HOST, origin: ORIGIN, cookie: csrf + '; ' + sessionCookie },
  }));
  const before = await patch();
  assert.equal(before.status, 200);
  fs.rmSync(ownerMappingPath());
  const after = await patch();
  assert.equal(after.status, 403);
  assert.deepEqual(await after.json(), { error: 'owner_session_renewal_refused' });
});

test('the real mint script refuses an operator-owned box without mapping, and succeeds after provision', () => {
  const scriptPath = fileURLToPath(new URL('../../../../scripts/mint-owner-login.ts', import.meta.url));
  const repoRoot = path.resolve(path.dirname(scriptPath), '..');
  fs.rmSync(ownerMappingPath(), { force: true });
  const blocked = spawnSync(process.execPath, ['--import', 'tsx', scriptPath, '--origin', ORIGIN],
    { cwd: repoRoot, env: process.env, encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(blocked.status, 0, 'mint must refuse without a mapping');
  assert.match(blocked.stderr || '', /owner-mapping|owner sign-in/i);
  assert.equal(blocked.stdout.trim(), '', 'no ticket may be printed when the preflight fails');
  writeOwnerMapping(buildOwnerMapping({ host: HOST, ownerEmail: OWNER_EMAIL, at: '2026-12-25T16:00:00.000Z' }));
  const ok = spawnSync(process.execPath, ['--import', 'tsx', scriptPath, '--origin', ORIGIN],
    { cwd: repoRoot, env: process.env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(ok.status, 0, ok.stderr?.slice(0, 300));
  assert.match((ok.stdout || '').split('\n')[0], /^https:\/\/owner-mapping-route\.example\/owner-login#ticket=/);
});

test('provision refuses to overwrite an existing mapping when the explicit owner changed (T10 regression)', () => {
  const scriptPath = fileURLToPath(new URL('../../../../scripts/owner-mapping.ts', import.meta.url));
  const repoRoot = path.resolve(path.dirname(scriptPath), '..');
  const before = fs.readFileSync(ownerMappingPath(), 'utf8');
  const saved = process.env.OPENCLAW_OWNER_CHAT_ID;
  process.env.OPENCLAW_OWNER_CHAT_ID = '6663821679'; // a different known operator id
  try {
    const r = spawnSync(process.execPath, ['--import', 'tsx', scriptPath, 'provision', '--owner-email', OWNER_EMAIL],
      { cwd: repoRoot, env: process.env, encoding: 'utf8', timeout: 60_000 });
    assert.notEqual(r.status, 0, 'provision must refuse to silently overwrite another owner mapping');
    assert.match(r.stderr || '', /different owner|refusing to overwrite/i);
    assert.equal(fs.readFileSync(ownerMappingPath(), 'utf8'), before, 'the on-disk mapping must be unchanged');
  } finally {
    process.env.OPENCLAW_OWNER_CHAT_ID = saved;
  }
});
