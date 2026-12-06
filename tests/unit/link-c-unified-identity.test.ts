/**
 * LINK-C — one email list, and signatures that survive.
 *
 * Defects this pins (DEC6 diagnosis):
 *   LINK-2  Every existing box carries a one-email `subjects` list filled with
 *           the contact email on file, so any other owner email that Cloudflare
 *           Access accepts is refused here. On a client-owned box (`kind:
 *           'self'`) the ONLY identity list is Cloudflare's: a token that
 *           passes signature, issuer, audience and expiry is accepted, and its
 *           signed email becomes the identity. An explicit `allowedEmails`
 *           list, when set, is still honoured. `kind: 'client'` keeps the
 *           exact-match rule.
 *   LINK-6  A ticket was refused with `access_identity_unregistered` unless the
 *           registry carried the Access triple — a provisioning prerequisite,
 *           not a verification of whoever opens the link.
 *   LINK-9  Tickets and sessions signed with the main API token died the moment
 *           a dedicated secret was added, because verification read only the
 *           dedicated secret. Verification now tries the dedicated secret
 *           first, then the main token.
 *   Item 5  When the `cf-access-jwt-assertion` header is absent (bypassed
 *           path), the same token is read from the `CF_Authorization` cookie
 *           and verified identically. Confirmed in Cloudflare's docs: the
 *           application cookie is domain/subdomain-scoped unless the opt-in
 *           Cookie Path Attribute is enabled, and Bypass disables edge
 *           enforcement for the matching path only.
 *
 * Isolated: no DB, no network (JWKS fetch stubbed), made-up hosts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';

const selfHost = 'self-lane.example';
const clientHost = 'client-lane.example';
const issuer = 'https://lane-access.example';
const audience = 'lane-audience';
const identity = { tenantId: 'lane-tenant', companyId: 'lane-company', installationId: 'lane-install' };
const registeredSelf = {
  ...identity, kind: 'self' as const, issuer, audience, subjects: ['contact@lane.example'],
};
const registeredClient = {
  ...identity, tenantId: 'lane-client-tenant', kind: 'client' as const, clientId: 'lane-client',
  issuer, audience, subjects: ['contact@lane.example'],
};

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  [selfHost]: registeredSelf,
  [clientHost]: registeredClient,
});
Object.assign(process.env, {
  MC_COMPANY_ID: identity.companyId,
  MC_INSTALLATION_ID: identity.installationId,
  MC_API_TOKEN: 'lane-main-api-token',
  MC_TENANT_PUBLIC_URL: `https://${selfHost}`,
});
delete process.env.MC_TENANT_SESSION_SECRET;
delete process.env.MC_INTERVIEW_COOKIE_SECRET;

function withRegistry(entries: Record<string, unknown>, fn: () => void | Promise<void>) {
  const saved = process.env.MC_TENANT_REGISTRY_JSON;
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify(entries);
  return Promise.resolve().then(fn).finally(() => {
    if (saved === undefined) delete process.env.MC_TENANT_REGISTRY_JSON;
    else process.env.MC_TENANT_REGISTRY_JSON = saved;
  });
}

// ---- RSA fixture for the verified Access JWT ----
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'lane-key', alg: 'RS256' };
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })) as typeof fetch;
test.after(() => { globalThis.fetch = realFetch; });

function accessJwt(email: string | null, overrides: Record<string, unknown> = {}) {
  const header = { alg: 'RS256', kid: 'lane-key' };
  const payload: Record<string, unknown> = {
    iss: issuer, sub: 'access-sub-lane', aud: [audience],
    exp: Math.floor(Date.now() / 1000) + 300,
    ...(email ? { email } : {}),
    ...overrides,
  };
  const content = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  return `${content}.${sign('RSA-SHA256', Buffer.from(content), privateKey).toString('base64url')}`;
}

function request(host: string, headers: Record<string, string> = {}) {
  return { headers: new Headers({ host, ...headers }) };
}

test('self box: a valid token for an email NOT on the registry list is accepted, and its signed email is the identity', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  const context = await resolveTenantContext(request(selfHost, {
    'cf-access-jwt-assertion': accessJwt('stranger@elsewhere.example'),
  }));
  assert.equal(context.kind, 'self');
  assert.equal(context.subject, 'stranger@elsewhere.example');
  assert.equal(context.email, 'stranger@elsewhere.example');
});

test('client box: the same valid token is refused — exact match is unchanged', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  await assert.rejects(
    resolveTenantContext(request(clientHost, { 'cf-access-jwt-assertion': accessJwt('stranger@elsewhere.example') })),
    'client-kind host must only accept a registered subject',
  );
});

test('a wrong audience is refused everywhere', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  for (const host of [selfHost, clientHost]) {
    await assert.rejects(
      resolveTenantContext(request(host, { 'cf-access-jwt-assertion': accessJwt('contact@lane.example', { aud: ['wrong-audience'] }) })),
      `${host} must refuse a token minted for another audience`,
    );
  }
});

test('an explicit allowedEmails list is still honoured on a self box', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  await withRegistry({ [selfHost]: { ...registeredSelf, allowedEmails: ['listed@lane.example'] } }, async () => {
    await assert.rejects(
      resolveTenantContext(request(selfHost, { 'cf-access-jwt-assertion': accessJwt('stranger@elsewhere.example') })),
      'an unlisted signed email is refused when allowedEmails is set',
    );
    const listed = await resolveTenantContext(request(selfHost, { 'cf-access-jwt-assertion': accessJwt('listed@lane.example') }));
    assert.equal(listed.subject, 'listed@lane.example');
  });
});

test('issuance: a self registration without the Access triple is no longer blocked (LINK-6)', async () => {
  const { invitationPrerequisites } = await import('../../src/lib/auth/tenant-context');
  await withRegistry({ [selfHost]: { ...identity, kind: 'self' } }, () => {
    const gate = invitationPrerequisites({ kind: 'self', installationId: identity.installationId, host: selfHost });
    assert.equal(gate.issuable, true);
    assert.deepEqual(gate.reasons, []);
    assert.ok(!gate.reasons.includes('access_identity_unregistered'));
  });
});

test('a session signed with the main token still verifies after a dedicated secret is added (LINK-9)', async () => {
  const { signTenantGrant, verifyTenantGrant } = await import('../../src/lib/auth/tenant-context');
  const grant = await signTenantGrant({
    purpose: 'session', tenantId: identity.tenantId, companyId: identity.companyId,
    subject: 'owner@lane.example', host: selfHost, installationId: identity.installationId,
    exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'lane-nonce-1',
  });
  assert.ok(await verifyTenantGrant(grant, selfHost, 'session'), 'main-token grant verifies before provisioning');
  process.env.MC_TENANT_SESSION_SECRET = 'lane-dedicated-secret';
  try {
    assert.ok(await verifyTenantGrant(grant, selfHost, 'session'), 'old main-token grant still verifies');
    const fresh = await signTenantGrant({
      purpose: 'session', tenantId: identity.tenantId, companyId: identity.companyId,
      subject: 'owner@lane.example', host: selfHost, installationId: identity.installationId,
      exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'lane-nonce-2',
    });
    assert.ok(await verifyTenantGrant(fresh, selfHost, 'session'), 'new grant signs with the dedicated secret');
  } finally {
    delete process.env.MC_TENANT_SESSION_SECRET;
  }
});

test('item 5: with no header, the same token is read from the CF_Authorization cookie and verified identically', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  const context = await resolveTenantContext(request(selfHost, {
    cookie: `CF_Authorization=${accessJwt('cookie@elsewhere.example')}`,
  }));
  assert.equal(context.subject, 'cookie@elsewhere.example');
  assert.equal(context.email, 'cookie@elsewhere.example');
});
