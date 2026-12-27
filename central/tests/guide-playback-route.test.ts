/**
 * Route-level synthetic regression tests for central guide playback.
 *
 * Run from central/:  node --import tsx --test tests/guide-playback-route.test.ts
 *
 * Everything is synthetic (see guide-fixture.ts): no live media, DB or network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { seal } from '../src/lib/core';
import { connect } from '../src/lib/connector';
import {
  createGuideHarness, buildSyntheticGuide, BLOCK_BYTES, ORIGIN, OWNER_TOKEN, sha,
} from './guide-fixture';

const guide = buildSyntheticGuide();
const h = createGuideHarness(guide);
h.addInstallation();
h.addSession(OWNER_TOKEN, 'inst-synthetic');

const SIZE = guide.assetBytes.get('offer.mp4')!.length; // 274489 = BLOCK_BYTES + 12345
const BYTES = guide.assetBytes.get('offer.mp4')!;

// distinct sessions used only by auth-gate tests
const T_NO_MEDIA = sha('token-no-media');
const T_INACTIVE = sha('token-inactive');
const T_EPOCH = sha('token-epoch-mismatch');
const T_EXPIRED = sha('token-expired');
const T_UNKNOWN = 'b'.repeat(64);

h.addInstallation({ id: 'inst-no-media', media_hash: '' });
h.addSession(T_NO_MEDIA, 'inst-no-media');
h.addInstallation({ id: 'inst-inactive', active: false });
h.addSession(T_INACTIVE, 'inst-inactive');
h.addSession(T_EPOCH, 'inst-synthetic', { epoch: '2' });
h.addSession(T_EXPIRED, 'inst-synthetic', { expired: true });
const T_BAD_MEDIA = sha('token-bad-media');
h.addInstallation({ id: 'inst-bad-media', media_hash: 'c'.repeat(64) });
h.addSession(T_BAD_MEDIA, 'inst-bad-media');

async function body(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

test.after(() => h.restore());

test('206 Range bytes=0-1023: exact Content-Range, video/mp4 headers, private/same-origin, body is the slice', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('content-length'), '1024');
  assert.equal(res.headers.get('content-range'), 'bytes 0-1023/' + SIZE);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const b = await body(res);
  assert.equal(b.length, 1024);
  assert.ok(b.equals(BYTES.subarray(0, 1024)));
  // one block-aligned contiguous upstream span was requested, not 1KB
  assert.deepEqual(h.fetchCalls.map(c => c.range), ['bytes=0-' + (BLOCK_BYTES - 1)]);
});

test('206 range crossing a 256 KiB block boundary authenticates both blocks and returns the exact slice', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/offer.mp4', { range: 'bytes=262100-262200' });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-length'), '101');
  assert.equal(res.headers.get('content-range'), 'bytes 262100-262200/' + SIZE);
  const b = await body(res);
  assert.ok(b.equals(BYTES.subarray(262100, 262201)));
  assert.deepEqual(h.fetchCalls.map(c => c.range), ['bytes=0-' + (SIZE - 1)]);
});

test('full GET (no Range) returns 200, the whole file, and no Content-Range', async () => {
  const res = await h.call('guides/offer.mp4');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('content-length'), String(SIZE));
  assert.equal(res.headers.get('content-range'), null);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  const b = await body(res);
  assert.equal(b.length, SIZE);
  assert.ok(b.equals(BYTES));
});

test('a GHL host that ignores Range (200 full body) still yields a correct 206 slice', async () => {
  h.fetchMode = 'full-200';
  try {
    const res = await h.call('guides/offer.mp4', { range: 'bytes=1024-2047' });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 1024-2047/' + SIZE);
    assert.equal(res.headers.get('content-length'), '1024');
    const b = await body(res);
    assert.ok(b.equals(BYTES.subarray(1024, 2048)));
  } finally {
    h.fetchMode = 'range';
  }
});

test('invalid, multiple or unsatisfiable ranges return 416 with bytes */<size> and no media', async () => {
  const invalid = ['bytes=999999999-', 'bytes=' + SIZE + '-', 'bytes=5-1', 'bytes=abc',
    'bytes=0-1,3-4', 'bytes=-0', ''];
  for (const range of invalid) {
    h.fetchCalls.length = 0;
    const res = await h.call('guides/offer.mp4', { range });
    assert.equal(res.status, 416, 'range ' + JSON.stringify(range));
    assert.equal(res.headers.get('content-range'), 'bytes */' + SIZE);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.notEqual((res.headers.get('content-type') || '').slice(0, 6), 'video/');
    assert.equal(h.fetchCalls.length, 0, 'no upstream fetch for ' + JSON.stringify(range));
    assert.equal((await body(res)).length, 0);
  }
});

test('suffix and open-ended ranges return 206 (docs: single byte ranges, open ends and suffixes)', async () => {
  const suffix = await h.call('guides/offer.mp4', { range: 'bytes=-100' });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes ' + (SIZE - 100) + '-' + (SIZE - 1) + '/' + SIZE);
  assert.equal(suffix.headers.get('content-length'), '100');
  assert.ok((await body(suffix)).equals(BYTES.subarray(SIZE - 100)));

  const open = await h.call('guides/offer.mp4', { range: 'bytes=262144-' });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), 'bytes 262144-' + (SIZE - 1) + '/' + SIZE);
  assert.equal(open.headers.get('content-length'), String(SIZE - 262144));
  assert.ok((await body(open)).equals(BYTES.subarray(262144)));

  const one = await h.call('guides/offer.mp4', { range: 'bytes=' + (SIZE - 1) + '-' + (SIZE - 1) });
  assert.equal(one.status, 206);
  assert.equal(one.headers.get('content-length'), '1');
  assert.ok((await body(one)).equals(BYTES.subarray(SIZE - 1)));
});

test('unknown clip returns 404 with the written-guide message', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/nope.mp4');
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), { error: 'This clip is unavailable. Read the written guide.' });
  assert.equal(h.fetchCalls.length, 0);
});

test('invalid guide names return 404 with or without a workspace header and never serve media', async () => {
  for (const name of ['guides/not-a-real-guide.mp4', 'guides/Offer.mp4', 'guides/offer.txt', 'guides/index.json']) {
    h.fetchCalls.length = 0;
    const noWorkspace = await h.call(name);
    assert.equal(noWorkspace.status, 404, name + ' without x-ats-workspace');
    assert.notEqual((noWorkspace.headers.get('content-type') || '').slice(0, 6), 'video/');
    const withWorkspace = await h.call(name, { headers: { 'x-ats-workspace': 'tab' } });
    assert.equal(withWorkspace.status, 404, name + ' with x-ats-workspace');
    assert.deepEqual(await withWorkspace.json(), { error: 'This clip is unavailable. Read the written guide.' });
    assert.equal(h.fetchCalls.length, 0);
  }
});

test('text fallback: missing media config yields the 404 written-guide message and no leak', async () => {
  const old = process.env.ATS_MEDIA_BACKEND;
  delete process.env.ATS_MEDIA_BACKEND;
  try {
    h.fetchCalls.length = 0;
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await res.json(), { error: 'This clip is unavailable. Read the written guide.' });
    assert.equal(h.fetchCalls.length, 0);
  } finally {
    process.env.ATS_MEDIA_BACKEND = old;
  }
});

test('media_hash gate: a session whose installation media hash is empty gets 404, never video', async () => {
  const res = await h.call('guides/offer.mp4', { token: T_NO_MEDIA, range: 'bytes=0-1023' });
  assert.equal(res.status, 404);
  assert.notEqual((res.headers.get('content-type') || '').slice(0, 6), 'video/');
  assert.equal((await body(res)).length < 200, true);
  assert.notEqual(res.headers.get('content-range'), 'bytes 0-1023/' + SIZE);
});

test('media_hash gate: a non-empty mismatched installation media hash gets 404, never video', async () => {
  h.fetchCalls.length = 0;
  const res = await h.call('guides/offer.mp4', { token: T_BAD_MEDIA, range: 'bytes=0-1023' });
  assert.equal(res.status, 404);
  assert.notEqual((res.headers.get('content-type') || '').slice(0, 6), 'video/');
  assert.equal((await body(res)).length < 200, true);
  assert.notEqual(res.headers.get('content-range'), 'bytes 0-1023/' + SIZE);
  assert.equal(h.fetchCalls.length, 0);
});

test('auth refusals: no/malformed/unknown cookie, wrong origin, cross-site, inactive, epoch-mismatch, expired', async () => {
  const unauth = [
    ['no cookie', { token: null }],
    ['malformed cookie', { token: 'not-hex' }],
    ['unknown token', { token: T_UNKNOWN }],
    ['wrong origin', { urlOrigin: 'https://evil.example' }],
    ['inactive installation', { token: T_INACTIVE }],
    ['epoch mismatch', { token: T_EPOCH }],
    ['expired session', { token: T_EXPIRED }],
  ] as const;
  for (const [label, opts] of unauth) {
    const res = await h.call('guides/offer.mp4', { ...(opts as any), range: 'bytes=0-1023' });
    assert.equal(res.status, 401, label);
    assert.notEqual((res.headers.get('content-type') || '').slice(0, 6), 'video/');
    const b = await body(res);
    assert.ok(b.length < 200, label + ' small body');
  }
  const cross = await h.call('guides/offer.mp4', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(cross.status, 403);
  const none = await h.call('guides/offer.mp4', { headers: { 'sec-fetch-site': 'none' }, range: 'bytes=0-1023' });
  assert.equal(none.status, 206, 'GET with sec-fetch-site: none is allowed');
  const same = await h.call('guides/offer.mp4', { headers: { 'sec-fetch-site': 'same-origin' }, range: 'bytes=0-1023' });
  assert.equal(same.status, 206);
});

test('an invalid first block returns 404 (written-guide fallback) and no bytes', async () => {
  const bad = guide.assetBytes.get('audience.mp4')!;
  const original = Buffer.from(bad);
  bad[0] ^= 0xff;
  try {
    const res = await h.call('guides/audience.mp4', { range: 'bytes=0-1023' });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'This clip is unavailable. Read the written guide.' });
  } finally {
    original.copy(bad);
  }
});

test('a later corrupt block interrupts playback before bytes from that block are sent', async () => {
  const buf = guide.assetBytes.get('offer.mp4')!;
  const original = Buffer.from(buf);
  buf[BLOCK_BYTES + 100] ^= 0xff;
  try {
    // Range spans both 256 KiB blocks, so block 1 is pulled after block 0 is served.
    const res = await h.call('guides/offer.mp4', { range: 'bytes=0-300000' });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 0-' + (SIZE - 1) + '/' + SIZE);
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(first.value!.length, BLOCK_BYTES);
    assert.ok(Buffer.from(first.value!).equals(original.subarray(0, BLOCK_BYTES)));
    await assert.rejects(async () => { await reader.read(); }, 'second block must fail the digest check');
  } finally {
    original.copy(buf);
  }
});

test('guide responses never expose the storage URL, index, manifest or transcript text', async () => {
  const res = await h.call('guides/offer.mp4', { range: 'bytes=0-1023' });
  const headers = JSON.stringify([...res.headers]);
  assert.equal(headers.includes('assets.cdn.filesafe.space'), false);
  assert.equal(headers.includes('guide-library'), false);
  const b = await body(res);
  assert.equal(b.includes('assets.cdn'), false);
  assert.equal(b.includes('ad-to-text.guide-library'), false);
  assert.equal(b.includes(Buffer.from(guide.clips[0].script.slice(0, 40))), false);

  const vtt = await h.call('guides/offer.vtt');
  assert.equal(vtt.status, 200);
  assert.equal(vtt.headers.get('content-type'), 'text/vtt; charset=utf-8');
  const jpg = await h.call('guides/offer.jpg');
  assert.equal(jpg.status, 200);
  assert.equal(jpg.headers.get('content-type'), 'image/jpeg');
});

test('connector rejects malformed JSON and out-of-order chunks with client errors and preserves valid uploads', async () => {
  const previousQuery = (Pool.prototype as any).query;
  const previousFetch = globalThis.fetch;
  const previousVault = process.env.ATS_VAULT_KEY;
  process.env.ATS_VAULT_KEY = 'd'.repeat(64);
  const token_hash = sha('connector-session-token');
  const installationId = 'inst-connector';
  const uploadId = '00000000-0000-4000-8000-000000000010';
  const campaignId = '00000000-0000-4000-8000-000000000011';
  const chunk = 2 * 1024 * 1024;
  const session: any = {
    id: installationId,
    scope: { origin: 'https://command.example', installationId, tenantId: 'tenant-connector',
      companyId: 'company-connector', locationId: 'loc-connector', workspaceId: 'ws-connector',
      permissionRevision: 'perm-1' },
    business: 'Synthetic Co', owner_hash: sha('owner'), epoch: '1', release_hash: sha('release'), media_hash: '',
    key_box: seal('portal/' + installationId, 'f'.repeat(64)),
    token_hash, tab_hash: sha('tab'), sealed: seal('grant/' + installationId + '/' + token_hash, 'grant-fixture'),
  };
  const { NextRequest } = await import('next/server');
  const request = (payload: string, type = 'application/json') =>
    new NextRequest('https://central.example/api/ad-to-text/assets', {
      method: 'POST', headers: { 'content-type': type }, body: payload,
    });
  const control = () => JSON.stringify({ uploadId, campaignId, count: 2, mime: 'image/png', purpose: 'photo' });
  const expectation = (status: number) => (error: any) => {
    assert.equal(error?.status, status);
    return true;
  };
  try {
    (Pool.prototype as any).query = async () => { throw new Error('unexpected database query'); };
    await assert.rejects(connect(request('{bad'), session, 'assets'), expectation(400));
    await assert.rejects(connect(request('null'), session, 'assets'), expectation(400));
    const gapRows = [
      { part: 0, sealed: seal([token_hash, uploadId, 0].join('/'), Buffer.alloc(chunk)) },
      { part: 2, sealed: seal([token_hash, uploadId, 2].join('/'), Buffer.from('tail')) },
    ];
    (Pool.prototype as any).query = async (sql: any) => {
      if (String(sql).includes('FROM upload_parts') && String(sql).includes('ORDER BY part')) return { rows: gapRows };
      throw new Error('unexpected database query: ' + String(sql));
    };
    await assert.rejects(connect(request(control()), session, 'assets'), expectation(409));

    const first = Buffer.alloc(chunk, 7), second = Buffer.from('final-chunk');
    const validRows = [
      { part: 0, sealed: seal([token_hash, uploadId, 0].join('/'), first) },
      { part: 1, sealed: seal([token_hash, uploadId, 1].join('/'), second) },
    ];
    const queries: Array<{ sql: string; params: any[] }> = [];
    (Pool.prototype as any).query = async (sql: any, params: any[] = []) => {
      queries.push({ sql: String(sql), params });
      if (String(sql).includes('FROM upload_parts') && String(sql).includes('ORDER BY part')) return { rows: validRows };
      if (String(sql).startsWith('INSERT INTO operations')) return { rows: [], rowCount: 1 };
      if (String(sql).startsWith('DELETE FROM upload_parts')) return { rows: [], rowCount: 1 };
      throw new Error('unexpected database query: ' + String(sql));
    };
    let captured: any = null;
    globalThis.fetch = (async (url: any, init: any) => {
      captured = { url: String(url), init };
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;
    const result = await connect(request(control()), session, 'assets');
    assert.equal(result.res.status, 200);
    assert.equal(captured.url, 'https://command.example/api/ad-to-text/portal');
    const envelope = JSON.parse(captured.init.body);
    assert.equal(envelope.path, 'assets');
    assert.equal(envelope.method, 'POST');
    assert.match(envelope.contentType, /^multipart\/form-data; boundary=/);
    const assembled = Buffer.from(envelope.payload, 'base64');
    assert.ok(assembled.includes(first.subarray(0, 64)));
    assert.ok(assembled.includes(second));
    assert.ok(queries.some(q => q.sql.startsWith('DELETE FROM upload_parts') &&
      q.params[0] === token_hash && q.params[1] === uploadId));

    const multipart = '--b\r\nContent-Disposition: form-data; name="campaignId"\r\n\r\n' + campaignId +
      '\r\n--b--\r\n';
    queries.length = 0;
    captured = null;
    const direct = await connect(request(multipart, 'multipart/form-data; boundary=b'), session, 'assets');
    assert.equal(direct.res.status, 200);
    const directEnvelope = JSON.parse(captured.init.body);
    assert.equal(Buffer.from(directEnvelope.payload, 'base64').toString(), multipart);
  } finally {
    (Pool.prototype as any).query = previousQuery;
    globalThis.fetch = previousFetch;
    if (previousVault === undefined) delete process.env.ATS_VAULT_KEY; else process.env.ATS_VAULT_KEY = previousVault;
  }
});
