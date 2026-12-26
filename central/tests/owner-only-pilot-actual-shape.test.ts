/**
 * Actual-shape reader tests for the owner-only pilot package (contract 1316).
 *
 * Reads the review-release-media synthetic actual-shape fixture (real manifest
 * schema ad-to-text.guide-library.v1 + no-schema GHL protected receipt fields)
 * on the portable volume. Read-only; no network/DB/live data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign as cryptoSign} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as oo from '../src/lib/owner-only-pilot';
import {
  readActualOwnerOnlyArtifacts, verifyActualSignedIndex, validateActualGuideLibrary, validateActualGhlReceipt,
  actualProtectedStoredBytes,
} from '../src/lib/owner-only-pilot-reader';

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const FX = here('./fixtures/owner-only-pilot-actual-shape/');
const META = join(FX, 'actual-shape-meta.json');
const EVIDENCE_DIR = FX;
const CTX = join(EVIDENCE_DIR, 'normalized-gate-context-v3.json');

const meta = JSON.parse(readFileSync(META, 'utf8'));
const ctx = JSON.parse(readFileSync(CTX, 'utf8'));
const artifactArgs = {
  libraryDir: join(FX, 'library'),
  protectedReceiptPath: join(FX, 'protected.json'),
  signingReceiptPath: join(FX, 'signing-receipt.json'),
  mediaPublicKeyPath: join(FX, 'media-public-key.pem'),
  ownerApprovalPath: join(FX, 'owner-approval.json'),
  expectedLocationId: meta.expectedLocationId,
  expectedFolderId: meta.expectedFolderId,
  mediaKeyHex: meta.mediaKeyHex,
  expectedSigningKeySpkiSha256: '174d8afbe8ec8392780209e4c02dbaccf3199f28c8dd43dc94ce8d7162549e3e',
  expectedOwnerApprovalSha256: meta.ownerSourceSha256,
  preReleasePath: join(FX, 'pre-release.json'),
  storedObjectsDir: join(FX, 'stored-objects'),
};
const actual = readActualOwnerOnlyArtifacts(artifactArgs);
const manifest = actual.manifest;

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

function assertionForScope(sc: any) {
  return {schema: 'ats.owner-launch-assertion.v1', version: 1, ownerActorSha256: sc.ownerIdentitySha256,
    sessionKind: 'owner', ownerSubject: sc.ownerSubject, grantSha256: 'b'.repeat(64),
    installationId: sc.installationId, activeReleaseDigest: sc.activeReleaseDigest,
    installationEpoch: sc.installationEpoch, issuedAt: '2026-12-26T18:00:00Z',
    expiresAt: '2026-12-27T18:00:00Z'};
}

test('actual-shape reader: manifest + no-schema GHL receipt + signed index produce the normalized assetBinding', () => {
  assert.equal(actual.binding.manifestSha256, ctx.assetBinding.manifestSha256);
  assert.equal(actual.binding.indexSha256, ctx.assetBinding.indexSha256);
  assert.equal(actual.binding.signingKeySpkiSha256, ctx.assetBinding.signingKeySpkiSha256);
  assert.equal(actual.binding.protectedGhlReceiptSha256, ctx.assetBinding.protectedGhlReceiptSha256);
  assert.equal(actual.binding.assetSetSha256, ctx.assetBinding.assetSetSha256);
  assert.deepEqual(actual.binding.blocks, ctx.assetBinding.blocks);
  assert.deepEqual(actual.binding.clips, ctx.assetBinding.clips);
  assert.equal(Object.keys(actual.binding.blocks).length, 39);
  assert.equal(Object.values(actual.binding.blocks).reduce((n, x) => n + x.length, 0), 40);
  assert.ok(actual.indexRaw.length > 1000);
  // stored .txt overhead: offer is 300001 B -> 2 blocks -> 400080 stored bytes
  const offer = actual.receipt.files['offer.mp4'];
  assert.equal(offer.bytes, 300001);
  assert.equal(offer.storedBytes, 400080);
  assert.equal(offer.storedBytes, actualProtectedStoredBytes(offer.bytes));
  assert.equal(actual.binding.blocks['offer.mp4'].length, 2);
  // rebuilt fixture: 13 real AES-256-GCM stored .txt objects match receipt storedSha256/storedBytes
  assert.equal(Object.keys(actual.receipt.files).length, 13);
});

test('actual-shape reader rejects manifest shape tampering (ad-to-text.guide-library.v1)', () => {
  const base = JSON.parse(manifest.manifestRaw.toString('utf8'));
  const cases: Array<[string, (m: any) => void]> = [
    ['schema', (m) => { m.schema = 'ats.owner-only-pilot-media-library.v1'; }],
    ['state', (m) => { m.state = 'approved-owner'; }],
    ['model', (m) => { m.model = 'other/model'; }],
    ['approvalBasis.kind', (m) => { m.approvalBasis.kind = 'human-review'; }],
    ['authorizationRef', (m) => { m.authorizationRef = 'owner-review:sha256:' + '0'.repeat(64); }],
    ['clip state', (m) => { m.clips.offer.state = 'pending'; }],
    ['clip reviewRef', (m) => { m.clips.offer.reviewRef = m.clips.offer.reviewRef + 'x'; }],
    ['clip files extra', (m) => { m.clips.offer.files.webm = {sha256: 'a'.repeat(64), bytes: 1}; }],
    ['clip duration', (m) => { m.clips.offer.durationMs = 45001; }],
    ['clip missing', (m) => { delete m.clips.sale; }],
    ['extra top field', (m) => { m.extra = true; }],
  ];
  for (const [label, mutate] of cases) {
    const m = clone(base);
    mutate(m);
    assert.throws(() => validateActualGuideLibrary(Buffer.from(JSON.stringify(m))), undefined, label);
  }
  assert.doesNotThrow(() => validateActualGuideLibrary(manifest.manifestRaw));
});

test('actual-shape reader rejects no-schema GHL receipt tampering and protected .txt overhead mistakes', () => {
  const base = JSON.parse(readFileSync(join(FX, 'protected.json'), 'utf8'));
  const args = {manifest, expectedLocationId: meta.expectedLocationId,
    expectedFolderId: meta.expectedFolderId, mediaKeyHex: meta.mediaKeyHex};
  const cases: Array<[string, (r: any) => void]> = [
    ['add schema key', (r) => { r.schema = 'ats.guide-protected-upload-receipt.v1'; }],
    ['wrong location', (r) => { r.locationId = 'other_location'; }],
    ['wrong folder', (r) => { r.folderId = 'other_folder'; }],
    ['wrong keyId', (r) => { r.keyId = '0'.repeat(64); }],
    ['inventory 12', (r) => { r.inventoryMatched = 12; }],
    ['mode', (r) => { r.mode = 'public'; }],
    ['storedBytes = plaintext bytes', (r) => { r.files['offer.mp4'].storedBytes = r.files['offer.mp4'].bytes; }],
    ['storedBytes +1', (r) => { r.files['offer.mp4'].storedBytes += 1; }],
    ['wrong host', (r) => { r.files['offer.mp4'].url = r.files['offer.mp4'].url.replace('assets.cdn.filesafe.space', 'evil.example'); }],
    ['not .txt', (r) => { r.files['offer.mp4'].url = r.files['offer.mp4'].url.replace('.txt', '.mp4'); }],
    ['wrong sha', (r) => { r.files['offer.mp4'].sha256 = '0'.repeat(64); }],
    ['duplicate fileId', (r) => { r.files['audience.mp4'].fileId = r.files['offer.mp4'].fileId; }],
    ['missing name', (r) => { delete r.files['offer.mp4'].name; }],
  ];
  for (const [label, mutate] of cases) {
    const r = clone(base);
    mutate(r);
    assert.throws(() => validateActualGhlReceipt(JSON.stringify(r), args), undefined, label);
  }
  assert.doesNotThrow(() => validateActualGhlReceipt(readFileSync(join(FX, 'protected.json'), 'utf8'), args));
});

test('actual-shape reader verifies the reconstructed signed index and rejects tampering', () => {
  assert.equal(actual.indexRaw.length, Buffer.byteLength(actual.indexRaw));
  assert.equal(createHash('sha256').update(actual.indexRaw).digest('hex'), ctx.assetBinding.indexSha256);
  assert.equal(actual.signingKeySpkiSha256, ctx.assetBinding.signingKeySpkiSha256);

  const signingRaw = readFileSync(join(FX, 'signing-receipt.json'), 'utf8');
  const signing = JSON.parse(signingRaw);
  const args = {manifest, blocks: actual.binding.blocks, signingReceiptRaw: signingRaw,
    mediaPublicKeyPem: meta.mediaPublicKeyPem, expectedSigningKeySpkiSha256: actual.signingKeySpkiSha256};

  // mutated signature is rejected
  const sig = {...signing, ATS_MEDIA_SIGNATURE: signing.ATS_MEDIA_SIGNATURE.replace(/^./, (c: string) => c === 'A' ? 'B' : 'A')};
  assert.throws(() => verifyActualSignedIndex({...args, signingReceiptRaw: JSON.stringify(sig)}));
  // mutated blocks change the reconstructed index -> digest no longer matches the signing receipt
  const blocks = clone(actual.binding.blocks); blocks['offer.mp4'][0] = '0'.repeat(64);
  assert.throws(() => verifyActualSignedIndex({...args, blocks}));
  // wrong media public key -> signature fails / SPKI pin differs
  const other = generateKeyPairSync('ed25519').publicKey.export({type: 'spki', format: 'pem'}).toString();
  assert.throws(() => verifyActualSignedIndex({...args, mediaPublicKeyPem: other}));
});

// --- end to end with operator-signed state + env pins: actual reader binding feeds ownerOnlyGate

const OP = generateKeyPairSync('ed25519');
const OP_PUBLIC_PEM = OP.publicKey.export({type: 'spki', format: 'pem'}).toString();
const OP_KEY_ID = createHash('sha256').update(OP.publicKey.export({type: 'spki', format: 'der'})).digest('hex');
const dir = mkdtempSync(join(tmpdir(), 'ats-owner-only-actual-'));
const statePath = join(dir, 'state.json');

function signState(state: any) {
  const unsigned = {...state}; delete unsigned.operatorSignature; delete unsigned.revocation;
  const signature = cryptoSign(null, Buffer.from(oo.ownerOnlyCanonicalJson(unsigned), 'utf8'), OP.privateKey).toString('base64');
  return {...state, operatorSignature: {algorithm: 'Ed25519', keyId: OP_KEY_ID, signature}};
}

test.after(() => {
  delete process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY;
  delete process.env.ATS_MEDIA_MANIFEST_SHA256;
  delete process.env.ATS_MEDIA_INDEX_SHA256;
  delete process.env.ATS_MEDIA_PUBLIC_KEY;
  rmSync(dir, {recursive: true, force: true});
});

test('actual reader binding + operator-signed state allows the gate at asOf, and revocation denies', () => {
  process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY = OP_PUBLIC_PEM;
  process.env.ATS_MEDIA_MANIFEST_SHA256 = actual.binding.manifestSha256!;
  process.env.ATS_MEDIA_INDEX_SHA256 = actual.binding.indexSha256!;
  process.env.ATS_MEDIA_PUBLIC_KEY = meta.mediaPublicKeyPem;

  const sc = ctx.authorization.scope;
  const session: any = {
    id: sc.installationId,
    scope: {origin: sc.commandOrigin, tenantId: sc.tenantId, companyId: sc.companyId,
      workspaceId: sc.workspaceId, locationId: sc.locationId, permissionRevision: sc.permissionRevision},
    owner_hash: sc.ownerSubject, epoch: String(sc.installationEpoch),
    release_hash: sc.activeReleaseDigest, owner_launch_assertion: assertionForScope(sc),
  };
  const state = {...clone(ctx), assetBinding: actual.binding};
  const signedState = signState(state);
  try {
    const now = Date.parse(ctx.asOf);
    const g = oo.ownerOnlyGate(session, null, {now, centralOrigin: sc.centralOrigin, state: signedState});
    assert.equal(g.allow, true, JSON.stringify(g));
    const t = oo.ownerOnlyGate(session, {name: 'offer.mp4', range: 'bytes=0-1023'}, {now, centralOrigin: sc.centralOrigin, state: signedState});
    assert.equal(t.allow, true, JSON.stringify(t));
    if (t.allow) assert.equal(t.asset!.bytes, 300001);

    // negative revocation: flip revoked, re-sign with the operator key -> deny and hidden guideBase
    const revoked = clone(state);
    revoked.revocation = {...revoked.revocation, revoked: true};
    const revokedState = signState(revoked);
    const d = oo.ownerOnlyGate(session, null, {now, centralOrigin: sc.centralOrigin, state: revokedState});
    assert.equal(d.allow, false);
    assert.equal(d.guideBase, '');
  } finally {
    // restore env
  }
});

// --- review-release-media delivered signed state fixture (operator Ed25519 envelope) ---
const signedPath = join(EVIDENCE_DIR, 'signed-state-v3.json');
const operatorPubPath = join(EVIDENCE_DIR, 'operator-public-key-v3.pem');

test('review-release-media signed-state-v3: canonical hash + operator pin allow the gate; tamper/wrong key deny', () => {
  const signed = JSON.parse(readFileSync(signedPath, 'utf8'));
  assert.equal(createHash('sha256').update(readFileSync(signedPath)).digest('hex'),
    'f65a1079c41831bc2664eded9ccc114ccdaaa09451b8c88ccfbe9ef4e538d5f5');
  const unsigned = {...signed}; delete unsigned.operatorSignature; delete unsigned.revocation;
  assert.equal(createHash('sha256').update(oo.ownerOnlyCanonicalJson(unsigned), 'utf8').digest('hex'),
    'a9b1c2ae9cecad509b41558dbff047e069bcaa99a4910fd3b5ef50e1820975ce');
  assert.equal(signed.operatorSignature.algorithm, 'Ed25519');
  assert.equal(signed.operatorSignature.keyId, '8d54c52de183120a1fd8774b27b7fa28ed272e8a4c0c12e34bafbd8011cf026b');

  const saved = {
    state: process.env.ATS_OWNER_ONLY_STATE,
    op: process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY,
    manifest: process.env.ATS_MEDIA_MANIFEST_SHA256,
    index: process.env.ATS_MEDIA_INDEX_SHA256,
    key: process.env.ATS_MEDIA_PUBLIC_KEY,
  };
  try {
    process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY = readFileSync(operatorPubPath, 'utf8');
    process.env.ATS_MEDIA_MANIFEST_SHA256 = signed.assetBinding.manifestSha256;
    process.env.ATS_MEDIA_INDEX_SHA256 = signed.assetBinding.indexSha256;
    process.env.ATS_MEDIA_PUBLIC_KEY = readFileSync(join(FX, 'media-public-key.pem'), 'utf8');
    const sc = signed.authorization.scope;
    const session: any = {
      id: sc.installationId,
      scope: {origin: sc.commandOrigin, tenantId: sc.tenantId, companyId: sc.companyId,
        workspaceId: sc.workspaceId, locationId: sc.locationId, permissionRevision: sc.permissionRevision},
      owner_hash: sc.ownerSubject, epoch: String(sc.installationEpoch),
      release_hash: sc.activeReleaseDigest, owner_launch_assertion: assertionForScope(sc),
    };
    const now = 1798311600 * 1000; // 2026-12-26T19:00:00Z, asOf
    const g = oo.ownerOnlyGate(session, null, {now, centralOrigin: sc.centralOrigin, state: signed});
    assert.equal(g.allow, true, JSON.stringify(g));
    assert.equal(g.guideBase, oo.OWNER_ONLY_GUIDE_BASE);
    const t = oo.ownerOnlyGate(session, {name: 'offer.mp4', range: 'bytes=0-1023'}, {now, centralOrigin: sc.centralOrigin, state: signed});
    assert.equal(t.allow, true, JSON.stringify(t));

    // wrong operator pin -> denied
    const other = generateKeyPairSync('ed25519').publicKey.export({type: 'spki', format: 'pem'}).toString();
    process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY = other;
    assert.equal(oo.ownerOnlyGate(session, null, {now, centralOrigin: sc.centralOrigin, state: signed}).allow, false);
    process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY = readFileSync(operatorPubPath, 'utf8');

    // tampered signed state -> denied (write a temp copy only; the operator fixture stays read-only)
    const bad = clone(signed);
    bad.authorization.expiresAt = '2026-12-27T18:00:01Z';
    assert.equal(oo.ownerOnlyGate(session, null, {now, centralOrigin: sc.centralOrigin, state: bad}).allow, false);
  } finally {
    for (const [k, v] of Object.entries({
      ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY: saved.op,
      ATS_MEDIA_MANIFEST_SHA256: saved.manifest, ATS_MEDIA_INDEX_SHA256: saved.index,
      ATS_MEDIA_PUBLIC_KEY: saved.key,
    })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});