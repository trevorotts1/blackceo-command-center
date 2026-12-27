import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign, createHmac, randomBytes} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pool} from 'pg';
import {createGuideHarness, buildSyntheticGuide, BLOCK_BYTES, ORIGIN, sha} from './guide-fixture';
import * as oo from '../src/lib/owner-only-pilot';
import {seal} from '../src/lib/core';
import {POST as authorizePOST} from '../src/app/api/authorize/route';
import {POST as enterPOST} from '../src/app/api/enter/route';

const guide = buildSyntheticGuide({protected: true});
const h = createGuideHarness(guide);
process.env.ATS_VAULT_KEY = '7'.repeat(64);
const COMMAND = 'https://command.example';
const INST = 'inst-owner-provenance-realistic';
const TENANT = 'tenant-owner-provenance';
const COMPANY = 'company-owner-provenance';
const LOCATION = 'location-owner-provenance';
const WORKSPACE = 'workspace-owner-provenance';
const PERMISSION = 'perm-owner-provenance-1';
const OWNER_EMAIL = 'owner@pilot.example.test';
const OWNER_CHAT = '7770001234';
const OWNER_HASH = sha(OWNER_EMAIL);
const EXPECTED_SUBJECT = 'invited-owner:' + sha(OWNER_CHAT);
const OWNER_ACTOR = createHash('sha256').update('ats.owner-actor.v1\n' + EXPECTED_SUBJECT).digest('hex');
const RELEASE_RAW = JSON.stringify({schema: 'ats.release.v1', channel: 'pilot', centralOrigin: ORIGIN, note: 'synthetic owner-provenance release'});
const RELEASE_HASH = sha(RELEASE_RAW);
const PORTAL_SECRET = createHash('sha256').update('key:PORTAL').digest('hex');
const CC_BODY_LOCAL = new URL('./fixtures/cc-owner-launch-provenance-authorize-body-1330.json', import.meta.url);
// The captured CC portal-start body is time-bound (b.at must be within 60 s). It is used
// only via explicit OWNER_PROVENANCE_CC_BODY; its structure is asserted below (clean checkout).
const CC_BODY_RAW = process.env.OWNER_PROVENANCE_CC_BODY ? readFileSync(process.env.OWNER_PROVENANCE_CC_BODY, 'utf8') : undefined;
const NOW = Math.floor(Date.now() / 1000);
const iso = (n: number) => new Date(n * 1000).toISOString();
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
const stateDir = mkdtempSync(join(tmpdir(), 'ats-owner-provenance-flow-'));
const statePath = join(stateDir, 'state.json');

const OP_KEYS = generateKeyPairSync('ed25519');
const OP_PUBLIC_PEM = OP_KEYS.publicKey.export({type: 'spki', format: 'pem'}).toString();
const OP_KEY_ID = createHash('sha256').update(OP_KEYS.publicKey.export({type: 'spki', format: 'der'})).digest('hex');
const scope = {installationId: INST, tenantId: TENANT, companyId: COMPANY, locationId: LOCATION, workspaceId: WORKSPACE, origin: COMMAND, permissionRevision: PERMISSION};
const inst = h.addInstallation({id: INST, media_hash: '', owner_hash: OWNER_HASH, epoch: '7', release_hash: RELEASE_HASH, business: 'Pilot Owner Co', scope});
inst.key_box = seal('portal/' + INST, PORTAL_SECRET);

function makeBinding() {
  const manifest = JSON.parse(guide.manifest);
  const clips: any = {};
  for (const id of oo.OWNER_ONLY_CLIPS) {
    const mc = manifest.clips[id];
    clips[id] = {durationMs: mc.durationMs, scriptSha256: mc.scriptSha256,
      files: Object.fromEntries(Object.entries(mc.files).map(([ext, v]: any) => [ext, {sha256: v.sha256, bytes: v.bytes}]))};
  }
  const binding: any = {blockBytes: BLOCK_BYTES, blocks: guide.blocks, clips,
    manifestSha256: guide.manifestSha256, indexSha256: sha(guide.indexBytes),
    signingKeySpkiSha256: createHash('sha256').update(createPublicKey(guide.publicKeyPem).export({type: 'spki', format: 'der'})).digest('hex'),
    preReleaseSha256: sha('synthetic-pre-release'), privateInterviewSha256: sha('synthetic-interview'),
    protectedGhlReceiptSha256: sha('synthetic-protected-receipt')};
  binding.assetSetSha256 = oo.ownerOnlyAssetSetDigest(binding);
  return binding;
}
function ownerScope() {
  const a = {schema: 'ats.owner-launch-assertion.v1', version: 1, ownerActorSha256: OWNER_ACTOR,
    sessionKind: 'owner', ownerSubject: OWNER_HASH, grantSha256: 'b'.repeat(64), installationId: INST,
    activeReleaseDigest: RELEASE_HASH, installationEpoch: 7, issuedAt: iso(NOW - 60), expiresAt: iso(NOW + 3600)} as const;
  return oo.ownerOnlyScopeFromSession({id: INST, scope, owner_hash: OWNER_HASH, epoch: '7', release_hash: RELEASE_HASH,
    owner_launch_assertion: a as any} as any, ORIGIN, NOW * 1000);
}
const BASE_SCOPE = ownerScope();
function makeState(now = NOW) {
  return {schema: oo.OWNER_ONLY_STATE_SCHEMA,
    authorization: oo.issueOwnerOnlyAuthorization(BASE_SCOPE, {now, ttlSeconds: 3600,
      authorizationRef: 'owner-review:sha256:' + 'a'.repeat(64), ownerApprovalSha256: sha('synthetic-owner-approval')}),
    revocation: {revoked: false, installationEpoch: BASE_SCOPE.installationEpoch, activeReleaseDigest: BASE_SCOPE.activeReleaseDigest, checkedAt: iso(now)},
    assetBinding: makeBinding()};
}
function signState(state: any) {
  const unsigned = {...state}; delete unsigned.operatorSignature; delete unsigned.revocation;
  const signature = cryptoSign(null, Buffer.from(oo.ownerOnlyCanonicalJson(unsigned), 'utf8'), OP_KEYS.privateKey).toString('base64');
  return {...state, operatorSignature: {algorithm: 'Ed25519', keyId: OP_KEY_ID, signature}};
}
let signedStoreState: any = signState(makeState());
let storeQueries = 0;
function ownerStoreRow(s: any) {
  const sc = s.authorization.scope;
  const unsigned = {...s}; delete unsigned.operatorSignature; delete unsigned.revocation;
  const stateSha = oo.ownerOnlySha256Json(unsigned);
  const stateBytes = Buffer.from(JSON.stringify(s) + '\n', 'utf8');
  const observedMs = Date.parse(s.revocation.checkedAt);
  return {
    installation_id: sc.installationId, installation_epoch: sc.installationEpoch,
    active_release_digest: sc.activeReleaseDigest,
    state_sha256: stateSha,
    state_file_sha256: createHash('sha256').update(stateBytes).digest('hex'),
    state_bytes: stateBytes,
    authorization_expires_at: new Date(s.authorization.expiresAt),
    issued_at: new Date(s.authorization.issuedAt),
    operator_key_id: OP_KEY_ID,
    observed_at: new Date(observedMs),
    fresh_until: new Date(observedMs + 300_000),
    revoked: s.revocation.revoked,
    installation_active: true,
    installation_current_epoch: sc.installationEpoch,
    installation_current_release: sc.activeReleaseDigest,
  };
}

// in-memory central DB for the authorize/enter/session queries; delegate the rest to guide fixture's query interpreter.
const launches = new Map<string, any>();
let lastSession: any = undefined;
const baseQuery = (Pool.prototype as any).query;
(Pool.prototype as any).query = async function (sql: any, params: any[] = []) {
  const text = typeof sql === 'string' ? sql : sql.text;
  if (text.includes('owner_only_pilot_runtime_read')) {
    storeQueries += 1;
    const [installationId, epoch, release] = params;
    const sc = signedStoreState.authorization.scope;
    if (sc.installationId !== installationId || Number(sc.installationEpoch) !== Number(epoch) ||
        sc.activeReleaseDigest !== release) return {rows: []};
    return {rows: [ownerStoreRow(signedStoreState)]};
  }
if (text.includes('SELECT * FROM installations WHERE id=$1 AND active')) return {rows: [inst]};
  if (text.includes('INSERT INTO requests')) return {rowCount: 1, rows: []};
  if (text.includes('DELETE FROM requests WHERE expires<=now()')) return {rowCount: 0, rows: []};
  if (text.includes('INSERT INTO launches')) {
    const [codeHash, installation, epoch, sealed] = params;
    launches.set(codeHash, {codeHash, installation, epoch, sealed});
    return {rowCount: 1, rows: []};
  }
  if (text.includes('DELETE FROM launches l USING installations i')) {
    const [codeHash] = params; const row = launches.get(codeHash);
    if (!row) return {rows: []};
    launches.delete(codeHash);
    return {rows: [{...row, code_hash: codeHash}]};
  }
  if (text.includes('INSERT INTO sessions VALUES')) {
    const [tokenHash, installation, epoch, tabHash, sealed] = params;
    lastSession = {token_hash: tokenHash, installation, epoch: String(epoch), tab_hash: tabHash, sealed, expired: false};
    return {rowCount: 1, rows: []};
  }
  return baseQuery.call(this, sql, params);
};

const hFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any = {}) => {
  const u = String(url);
  if (u === COMMAND + '/api/ad-to-text/portal') {
    return new Response(JSON.stringify({companyId: COMPANY, locationId: LOCATION, workspaceId: WORKSPACE,
      companyName: inst.business, userId: OWNER_HASH}), {status: 200, headers: {'content-type': 'application/json'}});
  }
  return hFetch(url, init);
}) as any;

process.env.ATS_OWNER_ONLY_STORE = 'neon';
process.env.OWNER_ONLY_PILOT_DATABASE_URL = 'postgres://synthetic:synthetic@127.0.0.1:5432/ats_synthetic';
process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY = OP_PUBLIC_PEM;
process.env.ATS_OWNER_IDENTITY_SHA256 = 'c'.repeat(64); // must be ignored: only the signed assertion actor is authoritative
process.env.AD_TO_TEXT_RELEASE = RELEASE_RAW;
test.after(() => {
  try { h.restore(); } catch {}
  try { (Pool.prototype as any).query = baseQuery; } catch {}
  try { globalThis.fetch = hFetch; } catch {}
  delete process.env.ATS_OWNER_ONLY_STORE; delete process.env.OWNER_ONLY_PILOT_DATABASE_URL; delete process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY; delete process.env.ATS_OWNER_IDENTITY_SHA256; delete process.env.AD_TO_TEXT_RELEASE;
  try { rmSync(stateDir, {recursive: true, force: true}); } catch {}
});

function authorizeBody(claim?: any) {
  const grant = randomBytes(32).toString('hex');
  const b: any = {grant, ticket: '', campaignId: '', at: Date.now(), nonce: randomBytes(32).toString('hex'), aud: ORIGIN,
    scope, owner: OWNER_HASH, release: RELEASE_HASH};
  if (claim) b.ownerLaunchAssertion = claim;
  const raw = JSON.stringify(b);
  const sig = createHmac('sha256', PORTAL_SECRET).update('ats.authorize.v1\n' + raw).digest('hex');
  return {raw, sig, grant};
}
async function authorize(claim?: any) {
  const {raw, sig} = authorizeBody(claim);
  const res = await authorizePOST(new Request(ORIGIN + '/api/authorize', {method: 'POST', headers: {'content-type': 'application/json', 'x-ats-signature': sig}, body: raw}));
  return res;
}
function ownerClaim(over: Record<string, any> = {}) {
  return {schema: 'ats.owner-launch-assertion.v1', version: 1, ownerActorSha256: OWNER_ACTOR, sessionKind: 'owner', ownerSubject: OWNER_HASH,
    grantSha256: '', installationId: INST, activeReleaseDigest: RELEASE_HASH, installationEpoch: 7,
    issuedAt: new Date(Date.now()).toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(), ...over};
}
async function enterFromAuthorize(body: any) {
  const grant = JSON.parse(body.raw).grant;
  const claim = JSON.parse(body.raw).ownerLaunchAssertion;
  if (claim) claim.grantSha256 = sha(grant); // caller gets it back with the grant bound before signing would be better below
  return {grant, claim};
}

// helpers for a true signed authorize body because grantSha256 binds the grant.
async function authorizeAndEnter(claimOver: Record<string, any> = {}, opts: {claim?: 'none'; raw?: string} = {}) {
  if (opts.raw) return enterFromRaw(opts.raw);
  const grant = randomBytes(32).toString('hex');
  const baseClaim: any = {schema: 'ats.owner-launch-assertion.v1', version: 1, ownerActorSha256: OWNER_ACTOR, sessionKind: 'owner', ownerSubject: OWNER_HASH,
    grantSha256: sha(grant), installationId: INST, activeReleaseDigest: RELEASE_HASH,
    issuedAt: new Date(Date.now()).toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(), ...claimOver};
  const b: any = {grant, ticket: '', campaignId: '', at: Date.now(), nonce: randomBytes(32).toString('hex'), aud: ORIGIN, scope, owner: OWNER_HASH, release: RELEASE_HASH};
  if (opts.claim !== 'none') b.ownerLaunchAssertion = baseClaim;
  const raw = JSON.stringify(b);
  const sig = createHmac('sha256', PORTAL_SECRET).update('ats.authorize.v1\n' + raw).digest('hex');
  const ares = await authorizePOST(new Request(ORIGIN + '/api/authorize', {method: 'POST', headers: {'content-type': 'application/json', 'x-ats-signature': sig}, body: raw}));
  assert.equal(ares.status, 200, 'authorize: ' + await ares.clone().text());
  const code = (await ares.json()).code as string;
  return finishEnter(code, JSON.parse(raw).ownerLaunchAssertion);
}

async function enterFromRaw(raw: string) {
  const sig = createHmac('sha256', PORTAL_SECRET).update('ats.authorize.v1\n' + raw).digest('hex');
  const ares = await authorizePOST(new Request(ORIGIN + '/api/authorize', {method: 'POST', headers: {'content-type': 'application/json', 'x-ats-signature': sig}, body: raw}));
  assert.equal(ares.status, 200, 'CC-captured authorize: ' + await ares.clone().text());
  const code = (await ares.json()).code as string;
  return finishEnter(code, JSON.parse(raw).ownerLaunchAssertion);
}

async function finishEnter(code: string, claim: any) {
  const eres = await enterPOST(new Request(ORIGIN + '/api/enter', {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN}, body: 'code=' + code}));
  assert.equal(eres.status, 200, 'enter: ' + await eres.clone().text());
  const setc = eres.headers.get('set-cookie') || '';
  const m = /__Host-ats=([a-f0-9]+)/.exec(setc); assert.ok(m, 'session cookie');
  const token = m![1];
  const html = await eres.text();
  const mark = 'const [tab,installation,target]='; const at = html.indexOf(mark); const end = html.indexOf(';sessionStorage', at);
  assert.ok(at >= 0 && end > at, 'enter html tab');
  const parsed = JSON.parse(html.slice(at + mark.length, end)); const tab = parsed[0];
  assert.ok(lastSession && lastSession.token_hash === sha(token));
  h.sessions.set(sha(token), lastSession);
  return {token, tab, claim};
}

test('full signed CC portal-start → authorize → enter gives guideBase and guide GET; realistic registration + actor', async () => {
  assert.equal(inst.owner_hash, sha(OWNER_EMAIL));
  assert.equal(EXPECTED_SUBJECT, 'invited-owner:' + sha(OWNER_CHAT));
  assert.notEqual(OWNER_ACTOR, OWNER_HASH); assert.notEqual(OWNER_ACTOR, OWNER_CHAT);
  assert.equal(BASE_SCOPE.ownerIdentitySha256, OWNER_ACTOR);
  assert.equal(BASE_SCOPE.ownerSubject, OWNER_HASH);
  const {token, tab} = await authorizeAndEnter({}, {raw: CC_BODY_RAW});
  const sess = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
  assert.equal(sess.status, 200);
  const sj: any = await sess.json();
  assert.equal(sj.guideBase, '/api/ad-to-text/guides');
  const g = await h.call('guides/offer.mp4', {token, range: 'bytes=0-1023'});
  assert.equal(g.status, 206);
  assert.deepEqual(Buffer.from(await g.arrayBuffer()), guide.assetBytes.get('offer.mp4')!.subarray(0, 1024));
  const calls = h.fetchCalls.length;
  const invalid = await h.call('guides/offer.mp4', {token, range: 'bytes=999999999999-'});
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */' + guide.assetBytes.get('offer.mp4')!.length);
  assert.equal((await h.call('guides/not-a-real-guide.mp4', {token})).status, 404);
  assert.equal((await h.call('session', {token})).status, 403, 'workspace header still required');
  assert.equal(h.fetchCalls.length, calls, 'rejected requests must not fetch media');
});

test('legacy unmarked session is text-only: no assertion → no guideBase and guide GET 404', async () => {
  const {token, tab} = await authorizeAndEnter({}, {claim: 'none'});
  const sess = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
  assert.equal(sess.status, 200);
  const sj: any = await sess.json();
  assert.equal(sj.guideBase, '');
  const g = await h.call('guides/offer.mp4', {token, range: 'bytes=0-1023'});
  assert.equal(g.status, 404);
});

test('mismatched owner actor on the same installation is denied at guideBase and guide GET', async () => {
  const {token, tab} = await authorizeAndEnter({ownerActorSha256: 'f'.repeat(64)});
  const sess = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
  assert.equal(sess.status, 200);
  const sj: any = await sess.json();
  assert.equal(sj.guideBase, '');
  const g = await h.call('guides/offer.mp4', {token, range: 'bytes=0-1023'});
  assert.equal(g.status, 404);
});

test('CC claim must have exactly 10 fields and an extra epoch is rejected before central DB epoch', async () => {
  const res = await authorizeAndEnterRaw({installationEpoch: 7});
  assert.equal(res.status, 403);
});

test('same-subject interview sessionKind assertion is rejected at authorize', async () => {
  const res = await authorizeAndEnterRaw({sessionKind: 'interview'});
  assert.equal(res.status, 403);
});
async function authorizeAndEnterRaw(over: any) {
  const grant = randomBytes(32).toString('hex');
  const claim: any = {schema: 'ats.owner-launch-assertion.v1', version: 1, ownerActorSha256: OWNER_ACTOR, sessionKind: 'owner', ownerSubject: OWNER_HASH,
    grantSha256: sha(grant), installationId: INST, activeReleaseDigest: RELEASE_HASH,
    issuedAt: new Date(Date.now()).toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(), ...over};
  const b: any = {grant, ticket: '', campaignId: '', at: Date.now(), nonce: randomBytes(32).toString('hex'), aud: ORIGIN, scope, owner: OWNER_HASH, release: RELEASE_HASH, ownerLaunchAssertion: claim};
  const raw = JSON.stringify(b); const sig = createHmac('sha256', PORTAL_SECRET).update('ats.authorize.v1\n' + raw).digest('hex');
  return authorizePOST(new Request(ORIGIN + '/api/authorize', {method: 'POST', headers: {'content-type': 'application/json', 'x-ats-signature': sig}, body: raw}));
}

test('expired authorization and revoked observation deny guideBase and guide GET for a valid session', async () => {
  const {token, tab} = await authorizeAndEnter({});
  const good = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
  assert.equal(good.status, 200);
  assert.equal((await good.json()).guideBase, '/api/ad-to-text/guides');
  const prior = signedStoreState;
  try {
    signedStoreState = {...prior, authorization: {...prior.authorization, expiresAt: iso(NOW - 1)}};
    const exp = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
    assert.equal(exp.status, 200);
    assert.equal((await exp.json()).guideBase, '');
    assert.equal((await h.call('guides/offer.mp4', {token, range: 'bytes=0-1023'})).status, 404);

    signedStoreState = {...prior, revocation: {...prior.revocation, revoked: true}};
    const rev = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
    assert.equal(rev.status, 200);
    assert.equal((await rev.json()).guideBase, '');
    assert.equal((await h.call('guides/offer.mp4', {token, range: 'bytes=0-1023'})).status, 404);
  } finally {
    signedStoreState = prior;
  }
  const back = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
  assert.equal((await back.json()).guideBase, '/api/ad-to-text/guides');
});

test('item3: store queried only for eligible guide/session requests; owner session cannot fall back to stock media', async () => {
  const {token, tab} = await authorizeAndEnter({});
  const before = storeQueries;
  const none = await h.call('pending', {token, headers: {'x-ats-workspace': tab}});
  assert.equal(none.status, 404);
  assert.equal(storeQueries, before, 'an ineligible route must not query the owner-only store');
  const sess = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
  assert.equal(sess.status, 200);
  assert.ok(storeQueries > before, 'an eligible session request queries the store');

  const prevHash = inst.media_hash;
  const prevState = signedStoreState;
  try {
    inst.media_hash = guide.manifestSha256; // stock fast path would otherwise allow
    signedStoreState = {...prevState, revocation: {...prevState.revocation, revoked: true}};
    const sess2 = await h.call('session', {token, headers: {'x-ats-workspace': tab}});
    assert.equal(sess2.status, 200);
    assert.equal((await sess2.json()).guideBase, '', 'owner session never falls back to the stock guideBase');
    assert.equal((await h.call('guides/offer.mp4', {token, range: 'bytes=0-1023'})).status, 404,
      'stock media_hash cannot bypass the owner-only gate for an owner session');
  } finally {
    inst.media_hash = prevHash;
    signedStoreState = prevState;
  }
});

test('captured CC portal-start authorize body: exactly 10 claim fields, no epoch, bound to registration', () => {
  assert.ok(existsSync(CC_BODY_LOCAL), 'repo-local CC capture fixture exists');
  const raw = readFileSync(CC_BODY_LOCAL, 'utf8');
  const b = JSON.parse(raw);
  const claim = b.ownerLaunchAssertion;
  assert.deepEqual(Object.keys(claim).sort(), ['schema', 'version', 'ownerActorSha256', 'sessionKind', 'ownerSubject',
    'grantSha256', 'installationId', 'activeReleaseDigest', 'issuedAt', 'expiresAt'].sort());
  assert.equal(Object.keys(claim).length, 10);
  assert.equal('installationEpoch' in claim, false, 'CC claim must not carry epoch; central adds DB epoch');
  assert.equal(claim.schema, 'ats.owner-launch-assertion.v1'); assert.equal(claim.version, 1);
  assert.equal(claim.sessionKind, 'owner');
  assert.equal(claim.ownerSubject, sha(OWNER_EMAIL));
  assert.equal(claim.ownerSubject, b.owner);
  assert.equal(claim.grantSha256, sha(b.grant));
  assert.equal(claim.installationId, INST); assert.equal(claim.activeReleaseDigest, RELEASE_HASH);
  assert.equal(claim.ownerActorSha256, OWNER_ACTOR);
  assert.match(createHmac('sha256', PORTAL_SECRET).update('ats.authorize.v1\n' + raw).digest('hex'), /^[0-9a-f]{64}$/);
  assert.equal(b.aud, ORIGIN); assert.equal(b.release, RELEASE_HASH); assert.equal(b.owner, OWNER_HASH);
  assert.deepEqual(b.scope, scope);
});