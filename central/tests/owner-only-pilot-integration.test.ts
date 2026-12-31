/**
 * Owner-only pilot media readiness — central integration tests (local, synthetic).
 *
 * Run from central/:  node --import tsx --test tests/owner-only-pilot-integration.test.ts
 *
 * These tests use the synthetic guide fixture (guide-fixture.ts) plus a temporary
 * owner-only state file: no live media, DB, network or credentials are touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Pool} from 'pg';
import {createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign} from 'node:crypto';
import {join} from 'node:path';
import {
  createGuideHarness, buildSyntheticGuide, BLOCK_BYTES, ORIGIN, OWNER_TOKEN, sha,
} from './guide-fixture';
import * as oo from '../src/lib/owner-only-pilot';

const guide = buildSyntheticGuide({protected: true});
const h = createGuideHarness(guide);
const INST = 'inst-owner-only';
const COMMAND = 'https://command.example';
const OWNER_IDENTITY = 'd82a5b7fef5a7084375e55e045d78d4c7fdaa74b61711356aef5c50b3e74b2fd';
// runtime-1337 #1: realistic registration value = hash(profile.ownerSubject), not a raw label.
const OWNER_SUBJECT = 'owner@pilot.example.test';
const OWNER_HASH = sha(OWNER_SUBJECT);
const EVIDENCE_DIR = fileURLToPath(new URL('./fixtures/owner-only-pilot-actual-shape/', import.meta.url));
const NORMALIZED_CTX = join(EVIDENCE_DIR, 'normalized-gate-context-v3.json');
const NORMALIZED_PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA//Jv3UjO3eyNqfLeo9zD2STX7mQBnxu6ohRYRyg9NaU=\n-----END PUBLIC KEY-----\n';
// Offsets from the test's own clock: a literal date expires and fails the whole file.
const ASSERTION_CLOCK = Date.now();
const assertionAt = (offsetSeconds: number, from = ASSERTION_CLOCK) => new Date(from + offsetSeconds * 1000).toISOString();
const ASSERTION_ISSUED = assertionAt(-3600);
const ASSERTION_EXPIRES = assertionAt(23 * 3600);
function makeOwnerLaunchAssertion(over: Record<string, any> = {}) {
  return {schema: 'ats.owner-launch-assertion.v1', version: 1, ownerActorSha256: OWNER_IDENTITY,
    sessionKind: 'owner', ownerSubject: OWNER_HASH, grantSha256: 'b'.repeat(64),
    installationId: INST, activeReleaseDigest: 'a'.repeat(64), installationEpoch: 7,
    issuedAt: ASSERTION_ISSUED, expiresAt: ASSERTION_EXPIRES, ...over};
}
const inst = h.addInstallation({
  id: INST, media_hash: '', owner_hash: OWNER_HASH, epoch: '7',
  release_hash: 'a'.repeat(64),
});
inst.scope = {...inst.scope, origin: COMMAND, permissionRevision: 'perm-synthetic-1'};
inst.owner_launch_assertion = makeOwnerLaunchAssertion();
h.addSession(OWNER_TOKEN, INST, {epoch: '7'});

const stockInst = h.addInstallation({id: 'inst-stock'});
const STOCK_TOKEN = sha('token-stock-media');
h.addSession(STOCK_TOKEN, 'inst-stock');

const BASE_SCOPE = oo.ownerOnlyScopeFromSession(inst as any, ORIGIN);

process.env.ATS_OWNER_ONLY_STORE = 'neon';
process.env.OWNER_ONLY_PILOT_DATABASE_URL = 'postgres://synthetic:synthetic@127.0.0.1:5432/ats_synthetic';

const OP_KEYS = generateKeyPairSync('ed25519');
const OP_PUBLIC_PEM = OP_KEYS.publicKey.export({type: 'spki', format: 'pem'}).toString();
const OP_KEY_ID = createHash('sha256').update(OP_KEYS.publicKey.export({type: 'spki', format: 'der'})).digest('hex');
process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY = OP_PUBLIC_PEM;

let storeState: any = null; // what the mocked owner-only Neon store returns for the owner installation

function ownerStoreRow(s: any) {
  const sc = (s.authorization && s.authorization.scope) || {};
  const u = {...s}; delete u.operatorSignature; delete u.revocation;
  const stateSha = oo.ownerOnlySha256Json(u);
  const stateBytes = Buffer.from(JSON.stringify(s) + '\n', 'utf8');
  const observedMs = Date.parse(s.revocation.checkedAt);
  return {
    installation_id: sc.installationId,
    installation_epoch: sc.installationEpoch,
    active_release_digest: sc.activeReleaseDigest,
    state_sha256: stateSha,
    state_file_sha256: createHash('sha256').update(stateBytes).digest('hex'),
    state_bytes: stateBytes,
    authorization_expires_at: s.authorization?.expiresAt,
    issued_at: s.authorization?.issuedAt,
    operator_key_id: OP_KEY_ID,
    observed_at: new Date(observedMs),
    fresh_until: new Date(observedMs + 300_000),
    revoked: s.revocation?.revoked,
    installation_active: true,
    installation_current_epoch: sc.installationEpoch,
    installation_current_release: sc.activeReleaseDigest,
  };
}

// In-memory stand-in for owner_only_pilot_runtime_v1 (state + observation + installations join).
const harnessQuery = (Pool.prototype as any).query;
(Pool.prototype as any).query = async function (sql: any, params: any[] = []) {
  const text = typeof sql === 'string' ? sql : sql.text;
  if (text.includes('owner_only_pilot_runtime_read')) {
    const [installationId, epoch, release] = params;
    const s = storeState;
    if (!s) return {rows: []};
    const sc = (s.authorization && s.authorization.scope) || {};
    if (sc.installationId !== installationId || Number(sc.installationEpoch) !== Number(epoch) ||
        sc.activeReleaseDigest !== release) return {rows: []};
    return {rows: [ownerStoreRow(s)]};
  }
  return harnessQuery.call(this, sql, params);
};

function signOwnerOnlyState(state: any) {
  const unsigned = {...state};
  delete unsigned.operatorSignature;
  delete unsigned.revocation;
  const signature = cryptoSign(null, Buffer.from(oo.ownerOnlyCanonicalJson(unsigned), 'utf8'), OP_KEYS.privateKey).toString('base64');
  return {...state, operatorSignature: {algorithm: 'Ed25519', keyId: OP_KEY_ID, signature}};
}

test.after(() => {
  delete process.env.ATS_OWNER_ONLY_STORE;
  delete process.env.OWNER_ONLY_PILOT_DATABASE_URL;
  delete process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY;
  h.restore();
  (Pool.prototype as any).query = harnessQuery;
});

const sec = () => Math.floor(Date.now() / 1000);
const iso = (n: number) => new Date(n * 1000).toISOString();
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

function bindingFromGuide() {
  const manifest = JSON.parse(guide.manifest);
  const clips: any = {};
  for (const id of oo.OWNER_ONLY_CLIPS) {
    const mc = manifest.clips[id];
    clips[id] = {
      durationMs: mc.durationMs, scriptSha256: mc.scriptSha256,
      files: Object.fromEntries(Object.entries(mc.files).map(([ext, v]: any) => [ext, {sha256: v.sha256, bytes: v.bytes}])),
    };
  }
  const binding: any = {
    blockBytes: BLOCK_BYTES, blocks: guide.blocks, clips,
    manifestSha256: guide.manifestSha256, indexSha256: sha(guide.indexBytes),
    signingKeySpkiSha256: sha('synthetic-signing-key-spki'),
    preReleaseSha256: sha('synthetic-pre-release'),
    privateInterviewSha256: sha('synthetic-interview'),
    protectedGhlReceiptSha256: sha('synthetic-protected-receipt'),
  };
  binding.assetSetSha256 = oo.ownerOnlyAssetSetDigest(binding);
  return binding;
}
const PINNED_SPKI = createHash('sha256')
  .update(createPublicKey(guide.publicKeyPem).export({type: 'spki', format: 'der'})).digest('hex');
const BASE_BINDING = bindingFromGuide();
BASE_BINDING.signingKeySpkiSha256 = PINNED_SPKI;

function makeState(now = sec(), over: Record<string, any> = {}) {
  return {
    schema: oo.OWNER_ONLY_STATE_SCHEMA,
    authorization: oo.issueOwnerOnlyAuthorization(BASE_SCOPE, {
      now, ttlSeconds: 3600,
      authorizationRef: 'owner-review:sha256:' + 'a'.repeat(64),
      ownerApprovalSha256: sha('synthetic-owner-approval'),
    }),
    revocation: {
      revoked: false, installationEpoch: BASE_SCOPE.installationEpoch,
      activeReleaseDigest: BASE_SCOPE.activeReleaseDigest, checkedAt: iso(now),
    },
    assetBinding: clone(BASE_BINDING),
    ...over,
  };
}

function writeState(state: any) { storeState = signOwnerOnlyState(state); }
function resetState() { writeState(makeState()); oo.resetOwnerOnlyCaches(); }

test.beforeEach(() => resetState());

function g(session: any, target: oo.OwnerOnlyTarget | null = null, opts: Record<string, any> = {}) {
  return oo.ownerOnlyGate(session, target, {state: storeState, ...opts});
}

function gate(nowMs?: number, target: oo.OwnerOnlyTarget | null = null, session: any = inst) {
  return g(session, target, nowMs === undefined ? {} : {now: nowMs});
}

// ----------------------------------------------------------------------------- positive path
test('owner-only gate allows the owner installation with an empty stock media_hash and serves exact 206 bytes', async () => {
  assert.equal(inst.media_hash, '');
  assert.equal(OWNER_ONLY_BASE_CHECK(), true);
  const res = await h.call('guides/offer.mp4', {range: 'bytes=0-1023'});
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 0-1023/' + guide.assetBytes.get('offer.mp4')!.length);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const got = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(got, guide.assetBytes.get('offer.mp4')!.subarray(0, 1024));

  const full = await h.call('guides/offer.mp4');
  assert.equal(full.status, 200);
  assert.equal((await full.arrayBuffer()).byteLength, guide.assetBytes.get('offer.mp4')!.length);
});

function OWNER_ONLY_BASE_CHECK() { return g(inst as any, null).allow; }

test('guideBase is the exact guide base only on allow, and hidden for every denial class', () => {
  assert.equal(g(inst as any, null).guideBase, oo.OWNER_ONLY_GUIDE_BASE);
  const bad = [
    {revocation: {...makeState().revocation, revoked: true}},
    {authorization: {...makeState().authorization, scopeSha256: 'f'.repeat(64)}},
  ];
  for (const over of bad) {
    writeState(makeState(sec(), over));
    const gd = g(inst as any, null);
    assert.equal(gd.allow, false);
    assert.equal(gd.guideBase, '');
  }
  // an invalid target is also hidden
  writeState(makeState());
  const badTarget = g(inst as any, {name: 'offer.txt', range: null});
  assert.equal(badTarget.allow, false);
  assert.equal(badTarget.guideBase, '');
});

test('the route hides the guide (404) when the owner-only gate denies after a valid state', async () => {
  writeState(makeState(sec(), {revocation: {...makeState().revocation, revoked: true}}));
  const res = await h.call('guides/offer.mp4', {range: 'bytes=0-1023'});
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), {error: 'Open Ad to Text again from your Command Center.'});
  assert.equal(g(inst as any, null).guideBase, '');
});

test('operator signature is mandatory: missing, tampered, wrong-key or wrong-keyId state is denied', () => {
  const signed = signOwnerOnlyState(makeState());
  storeState = signed;
  assert.equal(gate().allow, true);

  // missing operatorSignature
  storeState = makeState();
  assert.equal(gate().allow, false);
  // tampered payload after signing (signature no longer covers it)
  const tampered = clone(signed);
  tampered.authorization.expiresAt = '2026-12-27T18:00:01Z';
  storeState = tampered;
  assert.equal(gate().allow, false);
  // wrong keyId
  const wrongId = clone(signed);
  wrongId.operatorSignature.keyId = 'f'.repeat(64);
  storeState = wrongId;
  assert.equal(gate().allow, false);
  // wrong algorithm
  const wrongAlg = clone(signed);
  wrongAlg.operatorSignature.algorithm = 'HS256';
  storeState = wrongAlg;
  assert.equal(gate().allow, false);
  // corrupt signature bytes
  const corrupt = clone(signed);
  corrupt.operatorSignature.signature = Buffer.alloc(64).toString('base64');
  storeState = corrupt;
  assert.equal(gate().allow, false);
  // a valid signature by a DIFFERENT operator key is refused by the pinned env key
  const other = generateKeyPairSync('ed25519');
  const otherSig = cryptoSign(null, Buffer.from(oo.ownerOnlyCanonicalJson((() => { const u = clone(signed); delete u.operatorSignature; return u })()), 'utf8'), other.privateKey).toString('base64');
  storeState = {...signed, operatorSignature: {algorithm: 'Ed25519', keyId: OP_KEY_ID, signature: otherSig}};
  assert.equal(gate().allow, false);
  // restore a valid signed state
  writeState(makeState());
  assert.equal(gate().allow, true);
  assert.equal(g(inst as any, null).guideBase, oo.OWNER_ONLY_GUIDE_BASE);
});

test('owner-launch provenance assertion is REQUIRED: missing or invalid assertion hides guideBase and denies', () => {
  assert.equal(gate().allow, true);

  const noAssertion = clone(inst); delete noAssertion.owner_launch_assertion;
  const d0 = g(noAssertion, null);
  assert.equal(d0.allow, false);
  assert.equal(d0.guideBase, '');

  const cases: Array<[string, (a: any) => void]> = [
    ['schema', (a) => { a.schema = 'ats.owner-launch-assertion.v0'; }],
    ['version', (a) => { a.version = 2; }],
    ['sessionKind interview', (a) => { a.sessionKind = 'interview'; }],
    ['ownerSubject', (a) => { a.ownerSubject = 'other-owner'; }],
    ['installationId', (a) => { a.installationId = 'inst-other'; }],
    ['installationEpoch', (a) => { a.installationEpoch = 8; }],
    ['activeReleaseDigest', (a) => { a.activeReleaseDigest = 'c'.repeat(64); }],
    ['ownerActorSha256 bad', (a) => { a.ownerActorSha256 = 'zz'; }],
    ['grantSha256 bad', (a) => { a.grantSha256 = 'zz'; }],
    ['expired', (a) => { a.expiresAt = assertionAt(-1800); }],
    ['future issued', (a) => { a.issuedAt = assertionAt(4 * 3600); }],
    ['window > 24h', (a) => { a.expiresAt = assertionAt(29 * 3600); }],
    ['extra field', (a) => { a.extra = true; }],
  ];
  for (const [label, mutate] of cases) {
    const s = clone(inst);
    mutate(s.owner_launch_assertion);
    const d = g(s, null);
    assert.equal(d.allow, false, label);
    assert.equal(d.guideBase, '', label);
  }

  // access-only is an allowed provenance kind (approved #1117 access path)
  const access = clone(inst); access.owner_launch_assertion.sessionKind = 'access-only';
  assert.equal(g(access, null).allow, true);
});

test('owner launch assertion with an 8-hour window: accepted at 7h59, refused after 8 hours', async () => {
  const { validateOwnerLaunchAssertion } = await import('../src/lib/owner-launch-assertion');
  const t0 = Date.parse('2026-12-30T15:00:00Z');
  const a = makeOwnerLaunchAssertion({
    issuedAt: new Date(t0).toISOString(),
    expiresAt: new Date(t0 + 8 * 3600 * 1000).toISOString(),
  });
  const expected = { installationId: INST, installationEpoch: 7, activeReleaseDigest: 'a'.repeat(64), ownerSubject: OWNER_HASH };
  assert.equal(validateOwnerLaunchAssertion(a, expected, t0 + (7 * 3600 + 59 * 60) * 1000).expiresAt, a.expiresAt);
  assert.throws(() => validateOwnerLaunchAssertion(a, expected, t0 + (8 * 3600 + 60) * 1000), /has expired/);
});

test('realistic registration: owner_hash = hash(profile.ownerSubject); actor digest is distinct from the owner hash', () => {
  // runtime-1337 #1: register.ts sets owner_hash = hash(profile.ownerSubject); the fixture
  // must not use a raw label as owner_hash. ownerActorSha256 (assertion) is the domain
  // separated actor digest and stays distinct from owner_hash and from installation scope.
  assert.equal(OWNER_HASH, sha(OWNER_SUBJECT));
  assert.equal(inst.owner_hash, OWNER_HASH);
  assert.equal(inst.owner_launch_assertion.ownerSubject, inst.owner_hash);
  assert.notEqual(inst.owner_launch_assertion.ownerActorSha256, inst.owner_hash);
  assert.equal(inst.owner_launch_assertion.ownerActorSha256, OWNER_IDENTITY);
  assert.equal(gate().allow, true);
  // an actor digest equal to the owner hash (confusing the two) is not accepted as the actor provenance
  const confused = clone(inst);
  confused.owner_launch_assertion.ownerActorSha256 = OWNER_HASH;
  assert.equal(g(confused, null).allow, false);
});

// ----------------------------------------------------------------------------- scope pins
test('every server-derived scope field is pinned: one change denies', () => {
  assert.equal(gate().allow, true);
  const base = {
    id: inst.id, scope: {...inst.scope}, owner_hash: inst.owner_hash,
    epoch: inst.epoch, release_hash: inst.release_hash,
    owner_launch_assertion: clone(inst.owner_launch_assertion),
  };
  const changes: Array<[string, any]> = [
    ['tenantId', {...base.scope, tenantId: 'tenant-other'}],
    ['companyId', {...base.scope, companyId: 'company-other'}],
    ['locationId', {...base.scope, locationId: 'loc-other'}],
    ['workspaceId', {...base.scope, workspaceId: 'ws-other'}],
    ['permissionRevision', {...base.scope, permissionRevision: 'perm-other'}],
    ['commandOrigin', {...base.scope, origin: 'https://other-command.example'}],
    ['installationId', base.id + '-other'],
    ['ownerSubject', 'owner-hash-other'],
    ['ownerIdentitySha256', 'f'.repeat(64)],
    ['installationEpoch', '8'],
    ['activeReleaseDigest', 'b'.repeat(64)],
  ];
  for (const [label, v] of changes) {
    const s: any = clone(base);
    if (label === 'installationId') s.id = v;
    else if (label === 'ownerSubject') s.owner_hash = v;
    else if (label === 'ownerIdentitySha256') s.owner_launch_assertion.ownerActorSha256 = v;
    else if (label === 'installationEpoch') s.epoch = v;
    else if (label === 'activeReleaseDigest') s.release_hash = v;
    else s.scope = v;
    const d = g(s, null);
    assert.equal(d.allow, false, label);
    assert.equal((d as any).guideBase, '', label);
  }
  // central origin (the ATS_ORIGIN the session was checked against) is pinned too
  assert.equal(g(base as any, null, {centralOrigin: 'https://other-central.example'}).allow, false);
  // two identical origins are not a valid scope
  const equalScope: any = {...BASE_SCOPE, commandOrigin: BASE_SCOPE.centralOrigin};
  assert.throws(() => oo.validateOwnerOnlyScope(equalScope));
});

test('epoch and release pin the authorization: an epoch bump or new release invalidates it', () => {
  // the state was issued for epoch 7 / release aaaa; a session in epoch 8 is denied
  const bumped: any = {...inst, epoch: '8'};
  assert.equal(g(bumped, null).allow, false);
  const released: any = {...inst, release_hash: 'c'.repeat(64)};
  assert.equal(g(released, null).allow, false);
  assert.equal(gate().allow, true);
});

// ----------------------------------------------------------------------------- authorization window
test('current scoped authorization: not-before, expiry and skew boundaries', () => {
  const now = sec();
  const st = makeState(now);
  const exp = Math.floor(Date.parse(st.authorization.expiresAt) / 1000);
  st.revocation.checkedAt = iso(exp); // keep revocation fresh at the boundary
  writeState(st);
  assert.equal(gate((exp - 1) * 1000).allow, true);
  assert.equal(gate(exp * 1000).allow, false);
  resetState();
  assert.equal(gate(Date.now()).allow, true);

  // issuedAt up to +300s in the future is still acceptable (clock skew), +301 is not
  for (const [delta, expect] of [[300, true], [301, false]] as Array<[number, boolean]>) {
    const st = makeState(now);
    st.authorization = oo.issueOwnerOnlyAuthorization(BASE_SCOPE, {
      now: now + delta, ttlSeconds: 3600,
      authorizationRef: 'owner-review:sha256:' + 'a'.repeat(64),
      ownerApprovalSha256: sha('synthetic-owner-approval'),
    });
    writeState(st);
    assert.equal(gate(now * 1000).allow, expect, 'issuedAt now+' + delta);
  }
  // a ttl above 24h is refused by issuance
  assert.throws(() => oo.issueOwnerOnlyAuthorization(BASE_SCOPE, {
    now, ttlSeconds: 86401, authorizationRef: 'x', ownerApprovalSha256: 'a'.repeat(64),
  }));
});

test('authorization scope/owner fields are exact and a tampered digest denies', () => {
  const st = makeState();
  st.authorization = {...st.authorization, scopeSha256: 'f'.repeat(64)};
  writeState(st);
  assert.equal(gate().allow, false);
  const st2 = makeState();
  st2.authorization = {...st2.authorization, ownerSubject: 'somebody-else'};
  writeState(st2);
  assert.equal(gate().allow, false);
  const st3 = makeState();
  st3.authorization = {...st3.authorization, capability: 'production-release'};
  writeState(st3);
  assert.equal(gate().allow, false);
});

// ----------------------------------------------------------------------------- revocation
test('revocation: revoked, epoch, release and checkedAt freshness are all enforced', () => {
  const now = sec();
  writeState(makeState(now));
  assert.equal(gate(now * 1000).allow, true);
  const rev = makeState(now).revocation;
  for (const [label, change] of [
    ['revoked', {revoked: true}], ['revoked0', {revoked: 0}],
    ['epoch', {installationEpoch: 8}], ['release', {activeReleaseDigest: 'b'.repeat(64)}],
    ['stale', {checkedAt: iso(now - 301)}], ['future', {checkedAt: iso(now + 301)}],
  ] as Array<[string, any]>) {
    writeState(makeState(now, {revocation: {...rev, ...change}}));
    assert.equal(gate(now * 1000).allow, false, label);
  }
  writeState(makeState(now, {revocation: {...rev, checkedAt: iso(now - 300)}}));
  assert.equal(gate(now * 1000).allow, true);
});

test('state changes are re-read (a revocation flip denies without restarting the process)', () => {
  assert.equal(gate().allow, true);
  const revoked = makeState(sec(), {revocation: {...makeState().revocation, revoked: true}});
  writeState(revoked);
  assert.equal(gate().allow, false);
  writeState(makeState());
  assert.equal(gate().allow, true);
});

// ----------------------------------------------------------------------------- asset binding
test('asset binding is structurally validated once and tampering denies', () => {
  assert.equal(gate().allow, true);
  const mutations: Array<(b: any) => void> = [
    () => {}, // placeholder handled below
  ];
  void mutations;
  const cases: Array<[string, (b: any) => void]> = [
    ['missing clip', (b) => { delete b.clips.sale; }],
    ['extra clip', (b) => { b.clips.extra = clone(b.clips.sale); }],
    ['changed block hash', (b) => { b.blocks['offer.mp4'] = [...b.blocks['offer.mp4']]; b.blocks['offer.mp4'][0] = '0'.repeat(64); }],
    ['short block list', (b) => { b.blocks['offer.mp4'] = b.blocks['offer.mp4'].slice(0, -1); }],
    ['wrong blockBytes', (b) => { b.blockBytes = 1024; }],
    ['wrong bytes', (b) => { b.clips.offer.files.mp4.bytes += 1; }],
    ['wrong sha', (b) => { b.clips.offer.files.mp4.sha256 = '0'.repeat(64); }],
    ['over limit', (b) => { b.clips.offer.files.mp4.bytes = 120 * 1024 * 1024 + 1; }],
    ['bad duration', (b) => { b.clips.offer.durationMs = 45001; }],
    ['changed assetSetSha', (b) => { b.assetSetSha256 = 'e'.repeat(64); }],
  ];
  for (const [label, mutate] of cases) {
    const state = makeState();
    mutate(state.assetBinding);
    writeState(state);
    assert.equal(gate().allow, false, label);
  }
  writeState(makeState());
  assert.equal(gate().allow, true);
});

test('asset binding is tied to the pinned release: manifest/index/signing-key mismatches deny', () => {
  assert.equal(gate().allow, true);
  for (const [label, key] of [['manifest', 'manifestSha256'], ['index', 'indexSha256'], ['spki', 'signingKeySpkiSha256']] as const) {
    const state = makeState();
    state.assetBinding[key] = 'b'.repeat(64);
    writeState(state);
    assert.equal(gate().allow, false, label);
  }
  // the pinned release values match the synthetic guide env
  assert.equal(process.env.ATS_MEDIA_MANIFEST_SHA256, guide.manifestSha256);
  assert.equal(process.env.ATS_MEDIA_INDEX_SHA256, sha(guide.indexBytes));
  writeState(makeState());
  assert.equal(gate().allow, true);
});

test('per-asset targets: only served clip files and valid byte ranges are allowed', () => {
  writeState(makeState());
  for (const name of ['offer.mp4', 'offer.jpg', 'offer.vtt', 'sale.mp4']) {
    const d = gate(undefined, {name, range: null});
    assert.equal(d.allow, true, name);
    if (d.allow) assert.equal(d.asset!.name, name);
  }
  for (const name of ['offer.txt', 'nope.mp4', 'Offer.mp4', 'offer.mp4.png', 'offer']) {
    assert.equal(gate(undefined, {name, range: null}).allow, false, name);
  }
  for (const range of ['bytes=5-1', 'bytes=-0', 'bytes=0-1,4-5', 'bytes=abc', 'bytes=0-1-2', 'bytes=0-9999999999999999999999']) {
    assert.equal(gate(undefined, {name: 'offer.mp4', range}).allow, false, range);
  }
  for (const range of ['bytes=0-', 'bytes=-100']) {
    assert.equal(gate(undefined, {name: 'offer.mp4', range}).allow, true, range);
  }
});

test('per range requests do not re-scan the whole asset binding: validation is cached', () => {
  oo.resetOwnerOnlyCaches();
  writeState(makeState());
  assert.equal(gate(undefined, null).allow, true);
  assert.equal(oo.ownerOnlyStats.bindingValidations, 1);
  for (const [name, range] of [['offer.mp4', 'bytes=0-1023'], ['sale.jpg', 'bytes=0-10'], ['goal.vtt', 'bytes=0-']] as const) {
    assert.equal(gate(undefined, {name, range}).allow, true);
  }
  assert.equal(oo.ownerOnlyStats.bindingValidations, 1, 'binding must be validated once, not per range');
  assert.equal(oo.ownerOnlyStats.assetChecks, 3);
});

// ----------------------------------------------------------------------------- normal production route
test('normal production route is preserved: stock media_hash still allows guide playback', async () => {
  delete process.env.ATS_OWNER_ONLY_STORE;
  try {
    const res = await h.call('guides/offer.mp4', {token: STOCK_TOKEN, range: 'bytes=0-1023'});
    assert.equal(res.status, 206);
    const res2 = await h.call('guides/offer.mp4', {token: OWNER_TOKEN, range: 'bytes=0-1023'});
    assert.equal(res2.status, 404, 'owner-only install has an empty media_hash and no state -> hidden');
  } finally {
    process.env.ATS_OWNER_ONLY_STORE = 'neon';
  }
});

test('owner-only state does not disturb the stock media path for a production installation', async () => {
  // resetState() put a valid owner-only state for the owner installation in place.
  const stock = await h.call('guides/offer.mp4', {token: STOCK_TOKEN, range: 'bytes=0-1023'});
  assert.equal(stock.status, 206);
  const owner = await h.call('guides/offer.mp4', {token: OWNER_TOKEN, range: 'bytes=0-1023'});
  assert.equal(owner.status, 206);
});

test('the review-release-media normalized gate context v3 is accepted and its scope is exact', () => {
  const ctx = JSON.parse(readFileSync(NORMALIZED_CTX, 'utf8'));
  const sc = ctx.authorization.scope;
  const session: any = {
    id: sc.installationId,
    scope: {origin: sc.commandOrigin, tenantId: sc.tenantId, companyId: sc.companyId,
      workspaceId: sc.workspaceId, locationId: sc.locationId, permissionRevision: sc.permissionRevision},
    owner_hash: sc.ownerSubject, epoch: String(sc.installationEpoch),
    release_hash: sc.activeReleaseDigest,
    owner_launch_assertion: makeOwnerLaunchAssertion({ownerActorSha256: sc.ownerIdentitySha256,
      ownerSubject: sc.ownerSubject, installationId: sc.installationId,
      installationEpoch: sc.installationEpoch, activeReleaseDigest: sc.activeReleaseDigest,
      // this case is evaluated at the captured ctx.asOf, not at the wall clock
      issuedAt: assertionAt(-3600, Date.parse(ctx.asOf)), expiresAt: assertionAt(23 * 3600, Date.parse(ctx.asOf))}),
  };
  const derived = oo.ownerOnlyScopeFromSession(session, sc.centralOrigin, Date.parse(ctx.asOf));
  assert.equal(oo.ownerOnlySha256Json(derived), ctx.authorization.scopeSha256);
  assert.equal(oo.ownerOnlySha256Json(sc), ctx.authorization.scopeSha256);
  assert.deepEqual(Object.keys(derived).sort(), Object.keys(sc).sort());

  const saved = {
    manifest: process.env.ATS_MEDIA_MANIFEST_SHA256,
    index: process.env.ATS_MEDIA_INDEX_SHA256,
    key: process.env.ATS_MEDIA_PUBLIC_KEY,
  };
  try {
    process.env.ATS_MEDIA_MANIFEST_SHA256 = ctx.manifestSha256;
    process.env.ATS_MEDIA_INDEX_SHA256 = ctx.indexSha256;
    process.env.ATS_MEDIA_PUBLIC_KEY = NORMALIZED_PUBLIC_KEY;
    storeState = signOwnerOnlyState(ctx);
    const now = Date.parse(ctx.asOf);
    const gd = g(session, null, {now, centralOrigin: sc.centralOrigin});
    assert.equal(gd.allow, true, JSON.stringify(g));
    if (gd.allow) assert.equal(gd.guideBase, oo.OWNER_ONLY_GUIDE_BASE);
    const t = g(session, {name: 'offer.mp4', range: 'bytes=0-1023'}, {now, centralOrigin: sc.centralOrigin});
    assert.equal(t.allow, true, JSON.stringify(t));
    if (t.allow) assert.equal(t.asset!.name, 'offer.mp4');
  } finally {
    process.env.ATS_MEDIA_MANIFEST_SHA256 = saved.manifest!;
    process.env.ATS_MEDIA_INDEX_SHA256 = saved.index!;
    process.env.ATS_MEDIA_PUBLIC_KEY = saved.key!;
    resetState();
  }
});

test('the route wires the gate into both the guide branch and guideBase (source guard)', () => {
  const route = readFileSync(new URL('../src/app/api/ad-to-text/[...path]/route.ts', import.meta.url), 'utf8');
  assert.match(route, /import \{ownerOnlyGate\} from '@\/lib\/owner-only-pilot'/);
  assert.match(route, /import \{ownerOnlyStoreEnabled,loadOwnerOnlyStateForSession\} from '@\/lib\/owner-only-pilot-store'/);
  assert.match(route, /const stockMedia=!!s\.media_hash&&s\.media_hash===process\.env\.ATS_MEDIA_MANIFEST_SHA256/);
  assert.match(route, /if\(ownerOnlyStoreEnabled\(\)\)\{/);
  assert.match(route, /const ownerState=await loadOwnerOnlyStateForSession\(s,Date\.now\(\)\)/);
  assert.match(route, /check\(ownerOnlyGate\(s,\{name:parts\[1\],range:req\.headers\.get\('range'\)\},\{state:ownerState\}\)\.allow,404\)/);
  assert.match(route, /check\(stockMedia,404\)/);
  assert.match(route, /let guideBase=''/);
  assert.match(route, /if\(ownerState\)guideBase=ownerOnlyGate\(s,null,\{state:ownerState\}\)\.guideBase/);
  assert.match(route, /else if\(stockMedia\)guideBase='\/api\/ad-to-text\/guides'/);
  assert.match(route, /guideBase\}\)/);
  // The store is queried only in the eligible guide-GET branch and session branch.
  assert.equal((route.match(/loadOwnerOnlyStateForSession\(/g) ?? []).length, 2);
  // An owner-only state is authoritative; stock media_hash cannot bypass the gate.
  assert.ok(route.indexOf('if(ownerOnlyStoreEnabled())') < route.indexOf('check(stockMedia,404)'));
});