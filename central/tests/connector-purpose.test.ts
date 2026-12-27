import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { connect } from '../src/lib/connector';

test('chunked upload validates the image purpose before touching upload parts', async t => {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://db.invalid/test';
  const lookup = t.mock.method(Pool.prototype, 'query', async (sql: string) => {
    assert.match(sql, /^SELECT part,sealed FROM upload_parts/);
    return { rows: [] };
  });
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  const check = async (purpose: string, variant: unknown, status: number) => {
    const nextUrl = new URL('https://central.invalid/api/ad-to-text/assets');
    const req = Object.assign(new Request(nextUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uploadId: '00000000-0000-4000-8000-000000000010',
        campaignId: '00000000-0000-4000-8000-000000000011',
        count: 2, mime: 'image/png', purpose, variant }),
    }), { nextUrl });
    const session = { token_hash: 'fixture' } as Parameters<typeof connect>[1];
    await assert.rejects(connect(req as Parameters<typeof connect>[0], session, 'assets'), { status });
  };
  for (const purpose of ['photo', 'mockup']) {
    for (const v of ['A', false, 0]) await check(purpose, v, 400);
  }
  for (const v of [undefined, '', null, 'Z', ['A']]) await check('art', v, 400);
  assert.equal(lookup.mock.callCount(), 0);
  // Valid requests reach the empty parts lookup.
  for (const purpose of ['photo', 'mockup']) {
    for (const v of [undefined, '', null]) await check(purpose, v, 409);
  }
  await check('art', 'B', 409);
  assert.equal(lookup.mock.callCount(), 7);
});
