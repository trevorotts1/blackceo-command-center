/**
 * LINK-C — signatures that survive, and the cookie path.
 *
 * Defects this pins (DEC6 diagnosis):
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
 * The registry subject list stays authoritative on a `client` box: an Access
 * token whose signed email is neither a registered subject nor (when set) in
 * `allowedEmails` is refused there. On a `self` box (the client's own box) ONE
 * email list rules — Cloudflare's — so a token that passed signature, issuer,
 * audience, expiry and nbf is accepted and its signed email is the identity
 * even when the registry list is empty or does not hold it (H4, Trevor
 * 2026-12-09). An explicit `allowedEmails` list, when set, still applies on
 * both kinds of box. The LINK-6 issuance relaxation is NOT part of this
 * branch (H5 owns it).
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

test('a registered email is the identity on a self box', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  const context = await resolveTenantContext(request(selfHost, {
    'cf-access-jwt-assertion': accessJwt('contact@lane.example'),
  }));
  assert.equal(context.kind, 'self');
  assert.equal(context.subject, 'contact@lane.example');
  assert.equal(context.email, 'contact@lane.example');
});

test('a signed email outside the registry subject list is the identity on a self box, refused on a client box (H4)', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  // H4: the client's own box accepts a valid sign-in and its signed email is
  // the identity — there is no second list to be missing from.
  const selfContext = await resolveTenantContext(request(selfHost, {
    'cf-access-jwt-assertion': accessJwt('stranger@elsewhere.example'),
  }));
  assert.equal(selfContext.subject, 'stranger@elsewhere.example');
  assert.equal(selfContext.email, 'stranger@elsewhere.example');
  // BLOCKING if broken: a `client` box never accepts an unlisted email.
  await assert.rejects(
    resolveTenantContext(request(clientHost, { 'cf-access-jwt-assertion': accessJwt('stranger@elsewhere.example') })),
    'a client box must only accept a registered subject',
  );
});

test('an empty subject list still accepts a valid sign-in on a self box (H4)', async () => {
  const { resolveTenantContext } = await import('../../src/lib/auth/tenant-context');
  await withRegistry({ [selfHost]: { ...registeredSelf, subjects: [] } }, async () => {
    const context = await resolveTenantContext(request(selfHost, {
      'cf-access-jwt-assertion': accessJwt('owner@anywhere.example'),
    }));
    assert.equal(context.subject, 'owner@anywhere.example');
  });
  // A client registration with no list cannot verify anyone at all.
  await withRegistry({ [clientHost]: { ...registeredClient, subjects: [] } }, async () => {
    await assert.rejects(resolveTenantContext(request(clientHost, {
      'cf-access-jwt-assertion': accessJwt('contact@lane.example'),
    })));
  });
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
  await withRegistry({ [selfHost]: {
    ...registeredSelf, subjects: ['contact@lane.example', 'listed@lane.example'],
    allowedEmails: ['listed@lane.example'],
  } }, async () => {
    await assert.rejects(
      resolveTenantContext(request(selfHost, { 'cf-access-jwt-assertion': accessJwt('contact@lane.example') })),
      'a registered subject absent from allowedEmails is refused',
    );
    const listed = await resolveTenantContext(request(selfHost, { 'cf-access-jwt-assertion': accessJwt('listed@lane.example') }));
    assert.equal(listed.subject, 'listed@lane.example');
  });
});

test('ROW H5: a self registration without the Access triple still sends the link', async () => {
  const { invitationPrerequisites } = await import('../../src/lib/auth/tenant-context');
  await withRegistry({ [selfHost]: { ...identity, kind: 'self' } }, () => {
    const gate = invitationPrerequisites({ kind: 'self', installationId: identity.installationId, host: selfHost });
    // Trevor's order (row H5): the missing registration is a signal, never a
    // block on sending the link.
    assert.equal(gate.issuable, true);
    assert.deepEqual(gate.reasons, []);
    assert.equal(gate.registrationIdentityMissing, true);
  });
  // The completeness rule the review bar calls BLOCKING is unchanged: a
  // `client` host never becomes issuable through this relaxation.
  const client = invitationPrerequisites({ kind: 'client', installationId: identity.installationId, host: clientHost });
  assert.equal(client.issuable, false);
  assert.ok(client.reasons.includes('dedicated_self_registration'));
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
    cookie: `CF_Authorization=${accessJwt('contact@lane.example')}`,
  }));
  assert.equal(context.subject, 'contact@lane.example');
  assert.equal(context.email, 'contact@lane.example');
});
