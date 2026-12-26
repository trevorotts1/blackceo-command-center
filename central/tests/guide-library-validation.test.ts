/**
 * Guide-library validation adversarial tests: central/src/lib/media.ts
 * reviewedAssets(), verifyIndex() and ghlReceipt() against synthetic data only.
 *
 * No network, no DB, no environment, no live guide library: the synthetic
 * manifest/index/signature/receipt are built by the shared guide-fixture.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { BLOCK_BYTES, LOCATION, buildSyntheticGuide, sha } from './guide-fixture';
import { ghlReceipt, indexLimit, manifestLimit, reviewedAssets, verifyIndex } from '../src/lib/media.ts';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const guide = buildSyntheticGuide();
const manifestJson = guide.manifest;
const manifestObj = JSON.parse(manifestJson);
const indexBytes = guide.indexBytes;
const indexObj = JSON.parse(indexBytes.toString('utf8'));
const assetBytes = guide.assetBytes;
const blocks: Record<string, string[]> = guide.blocks;
const blockBytes = BLOCK_BYTES;
const scripts = guide.clips;
const fixturePrivateKey = createPrivateKey(guide.privateKeyPem);
const otherKeyPair = generateKeyPairSync('ed25519');
const rsaPair = generateKeyPairSync('rsa', { modulusLength: 1024 });

function pinFor(raw: Uint8Array, manifestHash: string, signer = fixturePrivateKey, publicKeyPem = guide.publicKeyPem) {
  return {
    hash: sha(raw), signature: sign(null, Buffer.from(raw), signer).toString('base64'),
    publicKey: publicKeyPem, manifestHash,
  };
}
const pin = { hash: sha(indexBytes), signature: guide.signature, publicKey: guide.publicKeyPem, manifestHash: guide.manifestSha256 };


function manifestWith(mutate: (m: any) => void) {
  const m = clone(manifestObj);
  mutate(m);
  return JSON.stringify(m);
}
function indexWith(build: (i: any) => void, manifest = manifestJson) {
  const i = clone(indexObj);
  i.manifest = manifest;
  i.manifestSha256 = sha(manifest);
  build(i);
  const raw = Buffer.from(JSON.stringify(i));
  return { raw, pin: pinFor(raw, sha(manifest)) };
}
function refused(fn: () => unknown) {
  assert.throws(fn, (err: any) => err instanceof Error, 'expected a refusal');
}

// ---------------------------------------------------------------------------
// reviewedAssets: the reviewed manifest contract
// ---------------------------------------------------------------------------

test('reviewedAssets accepts the exact reviewed 13-clip manifest (39 assets)', () => {
  const assets = reviewedAssets(manifestJson);
  assert.equal(assets.length, scripts.length * 3);
  assert.equal(new Set(assets.map(a => a.name)).size, 39);
  assert.deepEqual(assets.find(a => a.name === 'offer.mp4'), {
    name: 'offer.mp4', format: 'mp4', sha256: sha(assetBytes.get('offer.mp4')!), bytes: assetBytes.get('offer.mp4')!.length,
  });
  assert.ok(assets.every(a => /^[0-9a-f]{64}$/.test(a.sha256)));
  assert.ok(assets.every(a => a.bytes > 0));
});

test('reviewedAssets refuses manifest identity/version violations', () => {
  const cases: [string, (m: any) => void][] = [
    ['schema', m => { m.schema = 'ad-to-text.guide-library.v2'; }],
    ['state pending', m => { m.state = 'pending'; }],
    ['model', m => { m.model = 'other/model'; }],
    ['scriptRevision', m => { m.scriptRevision = 'r1'; }],
    ['language', m => { m.language = 'es'; }],
    ['version token', m => { m.version = 'v synthetic'; }],
    ['version empty', m => { m.version = ''; }],
    ['presenterRevision token', m => { m.presenterRevision = 'bad/presenter'; }],
    ['authorizationRef', m => { m.authorizationRef = ''; }],
  ];
  for (const [label, mutate] of cases) {
    refused(() => reviewedAssets(manifestWith(mutate)));
    assert.ok(label.length > 0);
  }
});

test('reviewedAssets refuses clip contract violations', () => {
  const cases: [string, (m: any) => void][] = [
    ['clip state pending', m => { m.clips.offer.state = 'pending'; }],
    ['clip scriptSha256 mismatch', m => { m.clips.offer.scriptSha256 = '0'.repeat(64); }],
    ['clip authorizationRef mismatch', m => { m.clips.offer.authorizationRef = 'other-auth'; }],
    ['clip reviewRef empty', m => { m.clips.offer.reviewRef = ''; }],
    ['duration 0', m => { m.clips.offer.durationMs = 0; }],
    ['duration too long', m => { m.clips.offer.durationMs = 45001; }],
    ['duration not integer', m => { m.clips.offer.durationMs = 1000.5; }],
    ['txt sha mismatch', m => { m.clips.offer.files.txt.sha256 = '0'.repeat(64); }],
    ['txt bytes mismatch', m => { m.clips.offer.files.txt.bytes += 1; }],
    ['missing format', m => { delete m.clips.offer.files.vtt; }],
    ['zero bytes', m => { m.clips.offer.files.jpg.bytes = 0; }],
    ['bad sha', m => { m.clips.offer.files.jpg.sha256 = 'not-a-sha'; }],
    ['oversize mp4', m => { m.clips.offer.files.mp4.bytes = 120 * 1024 * 1024 + 1; }],
    ['missing clip', m => { delete m.clips.offer; }],
    ['extra clip', m => { m.clips.extra = clone(m.clips.offer); }],
  ];
  for (const [label, mutate] of cases) {
    refused(() => reviewedAssets(manifestWith(mutate)));
    assert.ok(label.length > 0);
  }
});

test('reviewedAssets refuses a malformed or oversized manifest envelope', () => {
  refused(() => reviewedAssets(''));
  refused(() => reviewedAssets('not json'));
  refused(() => reviewedAssets('null'));
  refused(() => reviewedAssets(JSON.stringify({ ...manifestObj, padding: 'x'.repeat(manifestLimit) })));
});

// ---------------------------------------------------------------------------
// verifyIndex: signature, pin anchor and block-map validation
// ---------------------------------------------------------------------------

test('verifyIndex accepts the signed synthetic index and exposes exact block maps', () => {
  const lib = verifyIndex(indexBytes, pin);
  assert.equal(lib.size, 39);
  const offer = lib.get('offer.mp4')!;
  assert.equal(offer.blocks.length, Math.ceil(assetBytes.get('offer.mp4')!.length / blockBytes));
  assert.equal(offer.blocks.length, 2);
  assert.deepEqual(offer.blocks, indexObj.blocks['offer.mp4']);
  const small = lib.get('offer.jpg')!;
  assert.equal(small.blocks.length, 1);
  assert.equal(small.blocks[0], small.sha256);
});

test('verifyIndex refuses a pin mismatch, bad signature or non-ed25519 key', () => {
  // pin hash does not match the exact index bytes
  refused(() => verifyIndex(indexBytes, { ...pin, hash: '0'.repeat(64) }));
  // tampered signature over the same bytes
  refused(() => verifyIndex(indexBytes, { ...pin, signature: Buffer.alloc(64).toString('base64') }));
  // a valid signature from a different ed25519 key under the pinned public key
  refused(() => verifyIndex(indexBytes, pinFor(indexBytes, sha(manifestJson), otherKeyPair.privateKey, guide.publicKeyPem)));
  // a different valid ed25519 pin (its own key) is internally consistent and would be accepted:
  // the trust anchor is the pin from the signed release, not the index itself.
  assert.equal(verifyIndex(indexBytes, pinFor(indexBytes, sha(manifestJson), otherKeyPair.privateKey, otherKeyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString())).size, 39);
  // wrong key type (RSA) even with an otherwise consistent pin
  refused(() => verifyIndex(indexBytes, { ...pin, publicKey: rsaPair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }));
});

test('verifyIndex refuses malformed or over-limit index bytes', () => {
  const junk = Buffer.from([0xff, 0xfe, 0xff, 0x00, 0x7b]);
  refused(() => verifyIndex(junk, pinFor(junk, sha(manifestJson))));
  refused(() => verifyIndex(Buffer.from('not-json'), pinFor(Buffer.from('not-json'), sha(manifestJson))));
  const huge = Buffer.from(JSON.stringify({ ...indexObj, padding: 'x'.repeat(indexLimit) }));
  refused(() => verifyIndex(huge, pinFor(huge, sha(manifestJson))));
});

test('verifyIndex refuses index/manifest binding mismatches', () => {
  refused(() => verifyIndex(...Object.values(indexWith(i => { i.schema = 'ats.guide-index.v2'; })) as [Uint8Array, typeof pin]));
  refused(() => verifyIndex(...Object.values(indexWith(i => { i.blockBytes = blockBytes - 1; })) as [Uint8Array, typeof pin]));
  // manifest text changed but manifestSha256 left at the signed value
  refused(() => {
    const i = clone(indexObj);
    i.manifest = manifestJson.replace('v-synthetic-1', 'v-synthetic-2');
    const raw = Buffer.from(JSON.stringify(i));
    verifyIndex(raw, pinFor(raw, sha(manifestJson)));
  });
  // a new, internally consistent manifest hash that no longer matches the pin
  refused(() => {
    const otherManifest = manifestWith(m => { m.version = 'v-other-2'; });
    const i = clone(indexObj);
    i.manifest = otherManifest; i.manifestSha256 = sha(otherManifest);
    const raw = Buffer.from(JSON.stringify(i));
    verifyIndex(raw, pinFor(raw, sha(manifestJson)));
  });
});

test('verifyIndex refuses block-map violations', () => {
  refused(() => verifyIndex(...Object.values(indexWith(i => { delete i.blocks['offer.mp4']; })) as [Uint8Array, typeof pin]));
  refused(() => verifyIndex(...Object.values(indexWith(i => { i.blocks.extra = ['0'.repeat(64)]; })) as [Uint8Array, typeof pin]));
  refused(() => verifyIndex(...Object.values(indexWith(i => { i.blocks['offer.mp4'] = i.blocks['offer.mp4'].slice(1); })) as [Uint8Array, typeof pin]));
  refused(() => verifyIndex(...Object.values(indexWith(i => { i.blocks['offer.mp4'][0] = 'nothex'; })) as [Uint8Array, typeof pin]));
  refused(() => verifyIndex(...Object.values(indexWith(i => { i.blocks['offer.jpg'][0] = '0'.repeat(64); })) as [Uint8Array, typeof pin]));
  refused(() => verifyIndex(...Object.values(indexWith(i => { i.blocks['offer.jpg'] = 'x'; })) as [Uint8Array, typeof pin]));
});

// ---------------------------------------------------------------------------
// ghlReceipt: the GHL-stored (non-S3) guide library cross-tenant binding
// ---------------------------------------------------------------------------

function receiptFor() {
  const receipt: any = { locationId: LOCATION, folderId: 'folder_synthetic', files: {} };
  for (const s of scripts) {
    const id = (s as any).id;
    const b = assetBytes.get(id + '.mp4')!;
    receipt.files[id + '.mp4'] = {
      fileId: 'file_' + id, url: 'https://assets.cdn.filesafe.space/' + LOCATION + '/media/' + id + '.mp4',
      bytes: b.length, sha256: sha(b),
    };
  }
  return receipt;
}
const library = verifyIndex(indexBytes, pin);

test('ghlReceipt accepts a complete, location-bound synthetic receipt', () => {
  const out = ghlReceipt(receiptFor(), LOCATION, library);
  assert.equal(Object.keys(out.files).length, scripts.length);
  assert.equal(out.locationId, LOCATION);
});

test('ghlReceipt refuses cross-tenant and malformed receipts', () => {
  let r: any = receiptFor();
  r.files['offer.mp4'].url = 'https://assets.cdn.filesafe.space/other_location/media/offer.mp4';
  refused(() => ghlReceipt(r, LOCATION, library));
  r = receiptFor(); r.locationId = 'other_location';
  refused(() => ghlReceipt(r, LOCATION, library));
  r = receiptFor(); delete r.files['offer.mp4'];
  refused(() => ghlReceipt(r, LOCATION, library));
  r = receiptFor(); r.files['offer.mp4'].sha256 = '0'.repeat(64);
  refused(() => ghlReceipt(r, LOCATION, library));
  r = receiptFor(); r.files['offer.mp4'].bytes += 1;
  refused(() => ghlReceipt(r, LOCATION, library));
  r = receiptFor(); r.files['offer.mp4'].fileId = 'file_audience';
  refused(() => ghlReceipt(r, LOCATION, library));
  r = receiptFor(); r.files['offer.mp4'].url = 'https://evil.example/offer.mp4';
  refused(() => ghlReceipt(r, LOCATION, library));
  r = receiptFor(); r.files['extra.mp4'] = clone(r.files['offer.mp4']);
  refused(() => ghlReceipt(r, LOCATION, library));
});

test('ghlReceipt accepts the delivery-URL form only when fileId is bound', () => {
  const r: any = receiptFor();
  r.files['offer.mp4'].url = 'https://files.leadconnectorhq.com/file/file_offer/offer.mp4';
  assert.equal(Object.keys(ghlReceipt(r, LOCATION, library).files).length, scripts.length);
  r.files['offer.mp4'].url = 'https://files.leadconnectorhq.com/file/other_file/offer.mp4';
  refused(() => ghlReceipt(r, LOCATION, library));
});