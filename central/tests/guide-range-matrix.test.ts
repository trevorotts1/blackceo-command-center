/**
 * Synthetic guide playback — Range conformance matrix + library cache/retry contract.
 *
 * Run from central/:  node --import tsx --test tests/guide-range-matrix.test.ts
 *
 * Contract source: docs/media.md:13 — "Single byte ranges, open ends and suffixes
 * return 206. Invalid, multiple or unsatisfiable ranges return 416. A full response
 * returns 200." and "The server keeps a single verified immutable library index in
 * memory per warm process. Changing the release pins invalidates it. Failed loads
 * are retriable."
 *
 * Everything is synthetic (guide-fixture.ts): no live media, DB, network or credentials.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {NextRequest} from 'next/server';
import {Pool} from 'pg';
import {
  createGuideHarness, buildSyntheticGuide, BLOCK_BYTES, ORIGIN, OWNER_TOKEN, LOCATION,
} from './guide-fixture';

const guide = buildSyntheticGuide();
const h = createGuideHarness(guide);
h.addInstallation();
h.addSession(OWNER_TOKEN, 'inst-synthetic');

const BYTES = guide.assetBytes.get('offer.mp4')!;
const SIZE = BYTES.length; // 262144 + 12345 = 274489
const CLIP = 'guides/offer.mp4';

async function body(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

test.after(() => h.restore());

// ---------------------------------------------------------------------------
// 1. Range conformance matrix (docs/media.md:13)
// ---------------------------------------------------------------------------

type Case = {label: string; range: string | null; status: 200 | 206 | 416; start?: number; end?: number};

// Explicit expected spans (independent of the route's parser).
const CASES: Case[] = [
  {label: 'no Range -> 200 full response', range: null, status: 200, start: 0, end: SIZE - 1},
  {label: 'bytes=0-0 -> 206 single first byte', range: 'bytes=0-0', status: 206, start: 0, end: 0},
  {label: 'bytes=0-1023 -> 206', range: 'bytes=0-1023', status: 206, start: 0, end: 1023},
  {label: 'end of block 0 exactly', range: 'bytes=0-' + (BLOCK_BYTES - 1), status: 206, start: 0, end: BLOCK_BYTES - 1},
  {label: 'first byte of block 1', range: 'bytes=' + BLOCK_BYTES + '-' + BLOCK_BYTES, status: 206, start: BLOCK_BYTES, end: BLOCK_BYTES},
  {label: 'block boundary, one byte each side', range: 'bytes=' + (BLOCK_BYTES - 1) + '-' + BLOCK_BYTES, status: 206, start: BLOCK_BYTES - 1, end: BLOCK_BYTES},
  {label: 'start of block 0 through first byte of block 1', range: 'bytes=0-' + BLOCK_BYTES, status: 206, start: 0, end: BLOCK_BYTES},
  {label: 'last block start through EOF', range: 'bytes=' + BLOCK_BYTES + '-', status: 206, start: BLOCK_BYTES, end: SIZE - 1},
  {label: 'last byte only', range: 'bytes=' + (SIZE - 1) + '-' + (SIZE - 1), status: 206, start: SIZE - 1, end: SIZE - 1},
  {label: 'open end at last byte', range: 'bytes=' + (SIZE - 1) + '-', status: 206, start: SIZE - 1, end: SIZE - 1},
  {label: 'end beyond size is clipped to size-1', range: 'bytes=' + (SIZE - 2) + '-' + (SIZE + 100), status: 206, start: SIZE - 2, end: SIZE - 1},
  {label: 'huge (safe) last-byte-pos is clipped', range: 'bytes=0-999999999', status: 206, start: 0, end: SIZE - 1},
  {label: 'last-byte-pos == Number.MAX_SAFE_INTEGER is clipped', range: 'bytes=0-' + Number.MAX_SAFE_INTEGER, status: 206, start: 0, end: SIZE - 1},
  {label: 'zero-padded start and end', range: 'bytes=0000000000-0000001023', status: 206, start: 0, end: 1023},
  {label: 'leading/trailing whitespace is trimmed', range: '  bytes=0-1023  ', status: 206, start: 0, end: 1023},
  {label: 'unit is case-insensitive', range: 'Bytes=0-1023', status: 206, start: 0, end: 1023},
  {label: 'suffix: last byte', range: 'bytes=-1', status: 206, start: SIZE - 1, end: SIZE - 1},
  {label: 'suffix: last 1024 bytes', range: 'bytes=-1024', status: 206, start: SIZE - 1024, end: SIZE - 1},
  {label: 'suffix equal to file size -> whole file, still 206', range: 'bytes=-' + SIZE, status: 206, start: 0, end: SIZE - 1},
  {label: 'suffix larger than file -> whole file, still 206', range: 'bytes=-' + (SIZE + 1000), status: 206, start: 0, end: SIZE - 1},
  {label: 'open ended whole file', range: 'bytes=0-', status: 206, start: 0, end: SIZE - 1},
  {label: 'start == size is unsatisfiable', range: 'bytes=' + SIZE + '-', status: 416},
  {label: 'start > size is unsatisfiable', range: 'bytes=' + (SIZE + 1) + '-' + (SIZE + 5), status: 416},
  {label: 'reversed span', range: 'bytes=5-1', status: 416},
  {label: 'multiple ranges (comma)', range: 'bytes=0-1,3-4', status: 416},
  {label: 'multiple ranges (comma+space)', range: 'bytes=0-1, 3-4', status: 416},
  {label: 'empty suffix bytes=-0', range: 'bytes=-0', status: 416},
  {label: 'empty range value', range: '', status: 416},
  {label: 'whitespace-only range value', range: '   ', status: 416},
  {label: 'range without both boundaries', range: 'bytes=-', status: 416},
  {label: 'non numeric', range: 'bytes=abc', status: 416},
  {label: 'malformed triple', range: 'bytes=1-2-3', status: 416},
  {label: 'spaces around hyphen', range: 'bytes=0 - 1', status: 416},
  {label: 'unsigned plus', range: 'bytes=+1-2', status: 416},
  {label: 'missing unit', range: '0-1023', status: 416},
  {label: 'unknown unit', range: 'items=0-1', status: 416},
  {label: 'unsafe integer start (overflow)', range: 'bytes=99999999999999999999999999-', status: 416},
  {label: 'overflow last-byte-pos (unsafe integer) -> 416', range: 'bytes=0-9007199254740992', status: 416},
  {label: 'max-safe start still beyond size', range: 'bytes=9007199254740991-', status: 416},
  {label: 'negative notation', range: 'bytes=--1', status: 416},
  {label: 'unsafe integer suffix', range: 'bytes=-99999999999999999999999999', status: 416},
];

function blockSpanRange(start: number, end: number): string {
  const from = Math.floor(start / BLOCK_BYTES) * BLOCK_BYTES;
  const to = Math.min((Math.floor(end / BLOCK_BYTES) + 1) * BLOCK_BYTES, SIZE) - 1;
  return 'bytes=' + from + '-' + to;
}

for (const c of CASES) {
  test('range matrix: ' + c.label, async () => {
    h.fetchCalls.length = 0;
    const res = await h.call(CLIP, {range: c.range});
    assert.equal(res.status, c.status, 'status for ' + JSON.stringify(c.range));
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(res.headers.get('access-control-allow-origin'), null);

    if (c.status === 206) {
      const start = c.start!, end = c.end!;
      const len = end - start + 1;
      assert.equal(res.headers.get('content-type'), 'video/mp4');
      assert.equal(res.headers.get('accept-ranges'), 'bytes');
      assert.equal(res.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + SIZE);
      assert.equal(res.headers.get('content-length'), String(len));
      const b = await body(res);
      assert.equal(b.length, len, 'body length for ' + JSON.stringify(c.range));
      assert.ok(b.equals(BYTES.subarray(start, end + 1)), 'exact body slice for ' + JSON.stringify(c.range));
      assert.deepEqual(h.fetchCalls.map(x => x.range), [blockSpanRange(start, end)],
        'one block-rounded upstream span for ' + JSON.stringify(c.range));
      return;
    }

    if (c.status === 200) {
      assert.equal(res.headers.get('content-type'), 'video/mp4');
      assert.equal(res.headers.get('content-range'), null);
      assert.equal(res.headers.get('content-length'), String(SIZE));
      const b = await body(res);
      assert.equal(b.length, SIZE);
      assert.ok(b.equals(BYTES));
      assert.deepEqual(h.fetchCalls.map(x => x.range), [blockSpanRange(0, SIZE - 1)]);
      return;
    }

    // 416: no media, no upstream fetch, size-exact Content-Range.
    assert.equal(res.headers.get('content-range'), 'bytes */' + SIZE);
    assert.notEqual((res.headers.get('content-type') || '').slice(0, 6), 'video/');
    assert.equal(h.fetchCalls.length, 0, 'no upstream fetch for ' + JSON.stringify(c.range));
    assert.equal((await body(res)).length, 0);
  });
}

test('duplicate Range headers are combined by the runtime and rejected 416 (multiple ranges)', async () => {
  const {GET} = await import('../src/app/api/ad-to-text/[...path]/route.ts');
  const hd = new Headers();
  hd.set('cookie', '__Host-ats=' + OWNER_TOKEN);
  hd.append('range', 'bytes=0-1');
  hd.append('range', 'bytes=2-3');
  assert.match(hd.get('range')!, /bytes=0-1.*bytes=2-3/, 'duplicate header combined as a comma list');
  h.fetchCalls.length = 0;
  const req = new NextRequest(ORIGIN + '/api/ad-to-text/' + CLIP, {method: 'GET', headers: hd});
  const res = await (GET as any)(req, {params: Promise.resolve({path: CLIP.split('/')})});
  assert.equal(res.status, 416);
  assert.equal(res.headers.get('content-range'), 'bytes */' + SIZE);
  assert.equal(h.fetchCalls.length, 0);
  assert.equal((await body(res)).length, 0);
});

// ---------------------------------------------------------------------------
// 2. Library cache invalidation / failed-load retry contract
//    (docs/media.md:13 "single verified immutable library index in memory per warm
//    process. Changing the release pins invalidates it. Failed loads are retriable.")
// ---------------------------------------------------------------------------

const PIN_A = process.env.ATS_MEDIA_INDEX_SHA256!;
const PIN_B = 'b'.repeat(64); // syntactically valid pin; no library stored under this hash

type GuideQuery = {params: any[]};
const guideQueries: GuideQuery[] = [];
let failNextGuideQuery = false;
const harnessQuery = (Pool.prototype as any).query;
(Pool.prototype as any).query = async function (sql: any, params: any[] = []) {
  const text = typeof sql === 'string' ? sql : sql.text;
  if (text.includes('FROM guide_libraries')) {
    guideQueries.push({params: [...params]});
    if (failNextGuideQuery) {
      failNextGuideQuery = false;
      throw new Error('synthetic transient guide_libraries failure');
    }
  }
  return harnessQuery.call(this, sql, params);
};

test('library cache: warm index is reused; pin change invalidates; failed hash load returns 404; restore succeeds', async () => {
  const before = guideQueries.length;
  // Warm cache from the range matrix above: another call must not re-query guide_libraries.
  const warm = await h.call(CLIP, {range: 'bytes=0-1023'});
  assert.equal(warm.status, 206);
  await body(warm);
  assert.equal(guideQueries.length, before, 'warm cache reuses the in-memory library (no guide_libraries query)');

  // Change the release pin -> cache invalidated; a new guide_libraries query is issued with that hash.
  process.env.ATS_MEDIA_INDEX_SHA256 = PIN_B;
  try {
    const miss = await h.call(CLIP, {range: 'bytes=0-1023'});
    assert.equal(miss.status, 404);
    assert.equal(miss.headers.get('content-type'), 'application/json');
    assert.deepEqual(await miss.json(), {error: 'This clip is unavailable. Read the written guide.'});
    assert.equal(guideQueries.length, before + 1);
    assert.deepEqual(guideQueries[guideQueries.length - 1].params, [LOCATION, PIN_B]);
  } finally {
    process.env.ATS_MEDIA_INDEX_SHA256 = PIN_A;
  }

  // Restoring the pin clears the failed cached promise and the real load succeeds.
  const restored = await h.call(CLIP, {range: 'bytes=0-1023'});
  assert.equal(restored.status, 206);
  assert.equal(restored.headers.get('content-range'), 'bytes 0-1023/' + SIZE);
  const restoredBody = await body(restored);
  assert.equal(restoredBody.length, 1024);
  assert.ok(restoredBody.equals(BYTES.subarray(0, 1024)));
});

test('library cache: a transient guide_libraries throw gives 404 text then retries on the next request', async () => {
  // Evict the warm PIN_A cache with a pin change + failed load (PIN_B has no library row).
  process.env.ATS_MEDIA_INDEX_SHA256 = PIN_B;
  const evict = await h.call(CLIP, {range: 'bytes=0-1023'});
  assert.equal(evict.status, 404);
  await body(evict);
  process.env.ATS_MEDIA_INDEX_SHA256 = PIN_A;

  const before = guideQueries.length;
  failNextGuideQuery = true;
  const first = await h.call(CLIP, {range: 'bytes=0-1023'});
  assert.equal(first.status, 404, 'failed load falls back to the written guide');
  assert.deepEqual(await first.json(), {error: 'This clip is unavailable. Read the written guide.'});
  assert.equal(guideQueries.length, before + 1, 'first request attempted the load and threw');

  // No pin change, no manual invalidation: the next request must retry the load and succeed.
  const second = await h.call(CLIP, {range: 'bytes=0-1023'});
  assert.equal(second.status, 206, 'failed loads are retriable within the same pin');
  assert.equal(second.headers.get('content-range'), 'bytes 0-1023/' + SIZE);
  const b = await body(second);
  assert.equal(b.length, 1024);
  assert.ok(b.equals(BYTES.subarray(0, 1024)));
  assert.equal(guideQueries.length, before + 2);
  assert.deepEqual(guideQueries[guideQueries.length - 1].params, [LOCATION, PIN_A]);

  // After the retry succeeded the library is cached again: a third call must not query again.
  const third = await h.call(CLIP, {range: 'bytes=0-1023'});
  assert.equal(third.status, 206);
  await body(third);
  assert.equal(guideQueries.length, before + 2, 'successful retry repopulates the single warm cache');
});
