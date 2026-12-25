import '../../_isolated-db';
/**
 * B33 — scoped owner mapping for operator-owned installations (2026-12-25).
 *
 * Locks the incident: an operator-owned box whose explicit owner chat id is a
 * known OPERATOR id must NOT resolve an owner from the id alone. It needs the
 * scoped, approved owner mapping validated against the trusted self
 * registration (exact installation / tenant / company / host), the explicit
 * owner record, an operator id equal to the owner id, and an owner approval
 * naming an identity the registration already allows.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OWNER_MAPPING_SCHEMA,
  buildOwnerMapping,
  ensureOwnerMappingMarker,
  ownerLoginPreflight,
  ownerMappingMarkerPath,
  ownerMappingPath,
  ownerMappingPreflight,
  validateOwnerMapping,
  writeOwnerMapping,
  type OwnerMapping,
} from '../../../../src/lib/auth/owner-mapping';

const HOST = 'owner-mapping.example';
const OPERATOR_ID = '5252140759'; // built-in DEFAULT_OPERATOR_CHAT_IDS entry
const CLIENT_ID = '15550001111';
const OWNER_EMAIL = 'owner@example.test';
const REGISTRATION = {
  tenantId: 'om-tenant', companyId: 'om-company', installationId: 'om-install',
  kind: 'self' as const, subjects: [OWNER_EMAIL], allowedEmails: [OWNER_EMAIL],
};

function setup(overrides: Partial<Record<string, string>> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-owner-mapping-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  Object.assign(process.env, {
    OPENCLAW_WORKSPACE_ROOT: workspace,
    OPENCLAW_OWNER_CHAT_ID: OPERATOR_ID,
    CC_PUBLIC_URL: 'https://' + HOST,
    MC_TENANT_ID: REGISTRATION.tenantId,
    MC_COMPANY_ID: REGISTRATION.companyId,
    MC_INSTALLATION_ID: REGISTRATION.installationId,
    MC_TENANT_REGISTRY_JSON: JSON.stringify({ [HOST]: REGISTRATION }),
    ...overrides,
  });
  return { root, workspace };
}

function freshMapping(): OwnerMapping {
  return buildOwnerMapping({ host: HOST, ownerEmail: OWNER_EMAIL, at: '2026-12-25T16:00:00.000Z' });
}

test('mapping path is the workspace parent (the isolated HOME layout)', () => {
  const { workspace, root } = setup();
  assert.equal(ownerMappingPath(), path.join(root, 'owner-mapping.json'));
  assert.equal(ownerMappingMarkerPath(), path.join(root, '.operator-is-owner'));
  assert.equal(path.dirname(ownerMappingPath()), path.dirname(workspace));
});

test('operator-owned box without a mapping fails closed even when the legacy marker exists', () => {
  const { root } = setup();
  fs.writeFileSync(path.join(root, '.operator-is-owner'), 'legacy\n');
  const pre = ownerLoginPreflight(HOST);
  assert.equal(pre.ok, false);
  assert.equal(pre.ok ? '' : pre.code, 'owner_mapping_missing');
  assert.equal(ownerMappingPreflight(HOST).ok, false);
});

test('a valid scoped mapping resolves an operator owner for login', () => {
  setup();
  writeOwnerMapping(freshMapping());
  const pre = ownerLoginPreflight(HOST);
  assert.equal(pre.ok, true);
  if (pre.ok) {
    assert.equal(pre.source, 'owner-mapping');
    assert.equal(pre.ownerChatId, OPERATOR_ID);
  }
  assert.equal(ownerMappingPreflight(HOST).ok, true);
});

test('a mapped client-owned registration (non-operator owner) stays unchanged and needs no mapping', () => {
  setup({ OPENCLAW_OWNER_CHAT_ID: CLIENT_ID });
  const pre = ownerLoginPreflight(HOST);
  assert.equal(pre.ok, true);
  if (pre.ok) {
    assert.equal(pre.source, 'client-owner-record');
    assert.equal(pre.ownerChatId, CLIENT_ID);
  }
});

test('no explicit owner record anywhere is a fail-closed owner_record_missing', () => {
  setup({ OPENCLAW_OWNER_CHAT_ID: '' });
  const pre = ownerLoginPreflight(HOST);
  assert.equal(pre.ok, false);
  assert.equal(pre.ok ? '' : pre.code, 'owner_record_missing');
});

test('any exact-context mismatch blocks the mapping', () => {
  setup();
  const m = freshMapping();
  for (const [field, value, code] of [
    ['installationId', 'other-install', 'owner_mapping_installation_mismatch'],
    ['tenantId', 'other-tenant', 'owner_mapping_tenant_mismatch'],
    ['companyId', 'other-company', 'owner_mapping_company_mismatch'],
    ['host', 'other.example', 'owner_mapping_host_mismatch'],
  ] as const) {
    const bad = { ...m, [field]: value } as OwnerMapping;
    const r = validateOwnerMapping(bad, HOST);
    assert.equal(r.ok, false, field);
    assert.equal(r.ok ? '' : r.code, code, field);
  }
});

test('operator id must equal the explicit owner id and be a known operator', () => {
  setup();
  const m = freshMapping();
  assert.equal(validateOwnerMapping({ ...m, operatorChatId: CLIENT_ID }, HOST).ok, false);
  assert.equal(validateOwnerMapping({ ...m, ownerChatId: CLIENT_ID, operatorChatId: CLIENT_ID }, HOST).ok, false);
  // explicit record differs from mapping -> owner mismatch
  setup({ OPENCLAW_OWNER_CHAT_ID: '6663821679' });
  assert.equal(validateOwnerMapping(m, HOST).ok, false);
  assert.equal((validateOwnerMapping(m, HOST) as any).code, 'owner_mapping_owner_mismatch');
});

test('selfOwned must be true and only a self-kind registration can own a mapping', () => {
  setup();
  const m = freshMapping();
  assert.equal(validateOwnerMapping({ ...m, selfOwned: false }, HOST).ok, false);
  Object.assign(process.env, {
    MC_TENANT_REGISTRY_JSON: JSON.stringify({ [HOST]: { ...REGISTRATION, kind: 'client', clientId: 'c1' } }),
  });
  const r = validateOwnerMapping(m, HOST);
  assert.equal(r.ok, false);
  assert.equal(r.ok ? '' : r.code, 'owner_mapping_not_self_owned');
});

test('owner approval must name an identity allowed by the registration and be a real past time', () => {
  setup();
  const m = freshMapping();
  assert.equal(validateOwnerMapping({ ...m, authorization: { ...m.authorization, by: 'not-owner@example.test' } }, HOST).ok, false);
  assert.equal(validateOwnerMapping({ ...m, authorization: { ...m.authorization, at: '2999-01-01T00:00:00.000Z' } }, HOST).ok, false);
  assert.equal(validateOwnerMapping({ ...m, schema: 'nope' }, HOST).ok, false);
});

test('buildOwnerMapping rejects an owner email the registration does not allow', () => {
  setup();
  assert.throws(() => buildOwnerMapping({ host: HOST, ownerEmail: 'stranger@example.test' }));
});

test('writeOwnerMapping is 0600 and repair restores the legacy operator-owner marker', () => {
  const { root } = setup();
  const file = writeOwnerMapping(freshMapping());
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(root, '.operator-is-owner')), false);
  assert.equal(ensureOwnerMappingMarker(freshMapping()), true);
  assert.equal(fs.existsSync(path.join(root, '.operator-is-owner')), true);
  assert.match(fs.readFileSync(path.join(root, '.operator-is-owner'), 'utf8'), /Owner mapping approved/);
});

test('strict schema rejects placeholder shapes and extra fields on the authorization', () => {
  setup();
  const m = freshMapping();
  assert.equal(validateOwnerMapping({ ...m, authorization: { ...m.authorization, kind: 'self-attested' } }, HOST).ok, false);
  assert.equal(validateOwnerMapping({ ...m, authorization: 'yes' }, HOST).ok, false);
  assert.equal(validateOwnerMapping({ ...m, ownerSubject: 'invited-owner:deadbeef' }, HOST).ok, false);
});

test('the record schema is explicit and documented', () => {
  assert.equal(OWNER_MAPPING_SCHEMA, 'cc.owner-mapping.v1');
});
