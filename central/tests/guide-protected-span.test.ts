/**
 * Synthetic tests for the protected GHL .txt AES-256-GCM playback path.
 *
 * exercises media.ts:262-266 (url.endsWith('.txt') -> protectedSpan), all of
 * central/src/lib/ghl-protected.ts (record layout, Range read, redirects,
 * AAD, GCM tag, alignment guards) and the route auth/range plumbing on top.
 * Synthetic only: fake bytes, fake key, in-memory fetch, no live media.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuideHarness, buildSyntheticGuide, encodeProtectedBody,
  BLOCK_BYTES, OWNER_TOKEN, LOCATION, sha,
} from './guide-fixture';
import { protectedSpan } from '../src/lib/ghl-protected.ts';

const guide = buildSyntheticGuide({ protected: true });
const h = createGuideHarness(guide);
h.addInstallation();
h.addSession(OWNER_TOKEN, 'inst-synthetic');

const BYTES = guide.assetBytes.get('offer.mp4')!;
const SIZE = BYTES.length;
const STRIDE = Math.ceil((BLOCK_BYTES + 28) / 3) * 4; // 349564 base64 text bytes per full block
const TOTAL = STRIDE + Math.ceil((SIZE - BLOCK_BYTES + 28) / 3) * 4; // 366064
const pbody = () => guide.protectedBodies!.get('offer.txt')!;
const setBody = (b: Buffer) => { guide.protectedBodies!.set('offer.txt', b); };

test.after(() => h.restore());

test('protected .txt path: Range bytes=0-1023 decrypts block 0 (AES-256-GCM) and returns the exact slice', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('content-range'), 'bytes 0-1023/' + SIZE);
  assert.equal(res.headers.get('content-length'), '1024');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  const b = Buffer.from(await res.arrayBuffer());
  assert.ok(b.equals(BYTES.subarray(0, 1024)));
  assert.equal(h.fetchCalls.length, 1);
  assert.ok(h.fetchCalls[0].url.endsWith('/media/offer.txt'), 'protected .txt URL requested');
  assert.equal(h.fetchCalls[0].range, 'bytes=0-' + (STRIDE - 1));
});

test('protected .txt path: invalid range returns 416 before any protected read (same gate)', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/offer.mp4', { range: 'bytes=999999999-' });
  assert.equal(res.status, 416);
  assert.equal(res.headers.get('content-range'), 'bytes */' + SIZE);
  assert.equal(h.fetchCalls.length, 0);
});

test('protected .txt path: a range crossing the block boundary authenticates both AES-GCM records', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/offer.mp4', { range: 'bytes=262100-262200' });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 262100-262200/' + SIZE);
  assert.equal(res.headers.get('content-length'), '101');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(BYTES.subarray(262100, 262201)));
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].range, 'bytes=0-' + (TOTAL - 1));
});

test('protected .txt path: full GET (no Range) returns 200 and the whole decrypted plaintext', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/offer.mp4');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(SIZE));
  assert.equal(res.headers.get('content-range'), null);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(BYTES));
  assert.equal(h.fetchCalls[0].range, 'bytes=0-' + (TOTAL - 1));
});

test('protected .txt path: a storage host that ignores Range (200 full text body) still decrypts the requested slice', async () => {
  h.fetchMode = 'full-200';
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=1024-2047' });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 1024-2047/' + SIZE);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(BYTES.subarray(1024, 2048)));
  } finally {
    h.fetchMode = 'range';
  }
});

test('protected .txt negative: a tampered first-block ciphertext fails closed with the 404 written-guide message', async () => {
  const good = Buffer.from(pbody());
  const bad = Buffer.from(good); bad[100] ^= 0xff;
  setBody(bad);
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'This clip is unavailable. Read the written guide.' });
  } finally {
    setBody(good);
  }
});

test('protected .txt negative: a tampered later AES-GCM record interrupts playback before its bytes are sent', async () => {
  const good = Buffer.from(pbody());
  const bad = Buffer.from(good); bad[STRIDE + 100] ^= 0xff;
  setBody(bad);
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-300000' });
    assert.equal(res.status, 206);
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(first.value!.length, BLOCK_BYTES);
    assert.ok(Buffer.from(first.value!).equals(BYTES.subarray(0, BLOCK_BYTES)));
    await assert.rejects(async () => { await reader.read(); }, 'block 1 GCM tag must fail');
  } finally {
    setBody(good);
  }
});

test('protected .txt negative: missing or malformed ATS_GHL_MEDIA_KEY fails closed with 404', async () => {
  const saved = process.env.ATS_GHL_MEDIA_KEY;
  try {
    delete process.env.ATS_GHL_MEDIA_KEY;
    const a = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(a.status, 404);
    assert.equal((await a.json()).error, 'This clip is unavailable. Read the written guide.');
    process.env.ATS_GHL_MEDIA_KEY = 'not-a-hex-key';
    const b = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(b.status, 404);
  } finally {
    process.env.ATS_GHL_MEDIA_KEY = saved;
  }
});

test('protected .txt negative: a different media key fails GCM authentication -> 404', async () => {
  const saved = process.env.ATS_GHL_MEDIA_KEY;
  process.env.ATS_GHL_MEDIA_KEY = 'f'.repeat(64);
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 404);
  } finally {
    process.env.ATS_GHL_MEDIA_KEY = saved;
  }
});

test('protected .txt negative: wrong AAD (clip name mismatch) fails GCM authentication -> 404', async () => {
  const good = pbody();
  setBody(encodeProtectedBody('other.mp4', BYTES, sha(BYTES)));
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 404);
  } finally {
    setBody(good);
  }
});

test('protected .txt negative: garbage body of the expected total length fails closed -> 404', async () => {
  const good = pbody();
  setBody(Buffer.alloc(TOTAL, 0x41));
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'This clip is unavailable. Read the written guide.');
  } finally {
    setBody(good);
  }
});

test('protected .txt readStored: a 206 without Content-Length is accepted (only Content-Range is required)', async () => {
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    if (u.includes('assets.cdn.filesafe.space') && u.endsWith('offer.txt')) {
      const hd = new Headers(init.headers as any);
      const m = /^bytes=(\d+)-(\d+)$/.exec(hd.get('range') || '')!;
      const a = Number(m[1]), b = Math.min(Number(m[2]), TOTAL - 1);
      return new Response(pbody().subarray(a, b + 1), {
        status: 206, headers: { 'content-range': 'bytes ' + a + '-' + b + '/' + TOTAL },
      });
    }
    return baseFetch(url, init);
  }) as any;
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 206);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(BYTES.subarray(0, 1024)));
  } finally {
    globalThis.fetch = baseFetch;
  }
});

test('protected .txt readStored: a wrong Content-Range from storage fails closed -> 404', async () => {
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    if (u.includes('assets.cdn.filesafe.space') && u.endsWith('offer.txt')) {
      const hd = new Headers(init.headers as any);
      const m = /^bytes=(\d+)-(\d+)$/.exec(hd.get('range') || '')!;
      const a = Number(m[1]), b = Math.min(Number(m[2]), TOTAL - 1);
      return new Response(pbody().subarray(a, b + 1), {
        status: 206, headers: { 'content-range': 'bytes ' + a + '-' + (b - 1) + '/' + TOTAL },
      });
    }
    return baseFetch(url, init);
  }) as any;
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 404, 'bad Content-Range must fail closed');
  } finally {
    globalThis.fetch = baseFetch;
  }
});

test('protected .txt redirects: an allowed storage host is followed; an unlisted host is refused (404)', async () => {
  const baseFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.includes('assets.cdn.filesafe.space') && u.endsWith('offer.txt')) {
        return new Response(null, { status: 302, headers: { location: 'https://storage.googleapis.com/synthetic-bucket/offer.txt' } });
      }
      if (u.startsWith('https://storage.googleapis.com/')) {
        return baseFetch('https://assets.cdn.filesafe.space/' + LOCATION + '/media/offer.txt', init);
      }
      return baseFetch(url, init);
    }) as any;
    const ok = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(ok.status, 206);
    assert.ok(Buffer.from(await ok.arrayBuffer()).equals(BYTES.subarray(0, 1024)));

    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('assets.cdn.filesafe.space') && String(url).endsWith('offer.txt')) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/offer.txt' } });
      }
      throw new Error('unexpected fetch');
    }) as any;
    const bad = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(bad.status, 404);
  } finally {
    globalThis.fetch = baseFetch;
  }
});

test('protectedSpan direct: unaligned or out-of-bound spans and an over-4MiB clip are refused before any fetch', async () => {
  h.fetchCalls.length = 0;
  const u = 'https://assets.cdn.filesafe.space/' + LOCATION + '/media/offer.txt';
  await assert.rejects(protectedSpan(u, 'offer.mp4', sha(BYTES), SIZE, 1, 100));
  await assert.rejects(protectedSpan(u, 'offer.mp4', sha(BYTES), SIZE, 0, 100));
  await assert.rejects(protectedSpan(u, 'offer.mp4', sha(BYTES), SIZE, 0, SIZE + 5));
  await assert.rejects(protectedSpan(u, 'offer.mp4', sha(BYTES), 4 * 1024 * 1024 + 1, 0, BLOCK_BYTES - 1));
  assert.equal(h.fetchCalls.length, 0);
});

test('route auth still applies on the protected .txt path: no cookie -> 401, never media', async () => {
  const res = await h.call('guides/offer.mp4', { token: null, range: 'bytes=0-1023' });
  assert.equal(res.status, 401);
  assert.notEqual((res.headers.get('content-type') || '').slice(0, 6), 'video/');
});

test('protected .txt path: an exact-256KiB clip (no partial last record) decrypts with full strides', async () => {
  const envKeys = ['ATS_MEDIA_INDEX_SHA256', 'ATS_MEDIA_SIGNATURE', 'ATS_MEDIA_PUBLIC_KEY', 'ATS_MEDIA_MANIFEST_SHA256'] as const;
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const g2 = buildSyntheticGuide({ protected: true, longClipBytes: BLOCK_BYTES });
  const h2 = createGuideHarness(g2);
  h2.addInstallation(); h2.addSession(OWNER_TOKEN, 'inst-synthetic');
  try {
    const res = await h2.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 206);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(g2.assetBytes.get('offer.mp4')!.subarray(0, 1024)));
    assert.equal(h2.fetchCalls[0].range, 'bytes=0-' + (Math.ceil((BLOCK_BYTES + 28) / 3) * 4 - 1));
  } finally {
    h2.restore();
    for (const k of envKeys) process.env[k] = savedEnv[k] as string;
  }
});
