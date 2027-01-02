/**
 * Audit fix 12 (3): cancelling the revoke prompt in the operator access panel
 * revokes nothing, and a failed revoke request shows as failed.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-12-ops-revoke.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { requestTokenRevoke } from '../../src/components/podcast/OpsAccess';

const OPS_ACCESS_SRC = path.join(process.cwd(), 'src', 'components', 'podcast', 'OpsAccess.tsx');

function source(): string {
  return fs.readFileSync(OPS_ACCESS_SRC, 'utf8');
}

test('cancelling the revoke prompt returns before any request', () => {
  const src = source();
  assert.equal(src.includes("window.prompt('Reason for revoking this token?') ?? ''"), false, 'cancel must not become an empty reason');
  assert.ok(src.includes('if (reason === null) return;'), 'null prompt result returns early');
  const cancelAt = src.indexOf('if (reason === null) return;');
  const requestAt = src.indexOf('await requestTokenRevoke(');
  assert.ok(cancelAt !== -1 && requestAt !== -1 && cancelAt < requestAt, 'cancel check runs before the revoke request');
});

test('a failed revoke response returns the failure message', async () => {
  const originalFetch = globalThis.fetch;
  const seen: { url?: string; init?: RequestInit } = {};
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.url = String(url);
    seen.init = init;
    return new Response(JSON.stringify({ error: 'Access unavailable' }), { status: 403 });
  }) as typeof fetch;
  try {
    const failure = await requestTokenRevoke('pdt_test', 'no longer needed');
    assert.equal(failure, 'The revoke request failed. The token was not revoked.');
    assert.equal(seen.url, '/api/podcast/ops/tokens/pdt_test');
    assert.equal(seen.init?.method, 'DELETE');
    assert.deepEqual(JSON.parse(String(seen.init?.body)), { reason: 'no longer needed' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a network failure returns the failure message', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('offline');
  }) as typeof fetch;
  try {
    const failure = await requestTokenRevoke('pdt_test', 'no longer needed');
    assert.equal(failure, 'The revoke request failed. Could not reach the server, so the token was not revoked.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a successful revoke response returns null', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ revokedAt: '2027-01-01 00:00:00' }), { status: 200 })) as typeof fetch;
  try {
    const failure = await requestTokenRevoke('pdt_test', 'no longer needed');
    assert.equal(failure, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the panel shows a revoke failure as an alert', () => {
  const src = source();
  assert.ok(src.includes('{revokeError ? ('), 'failure is rendered');
  assert.ok(src.includes('role="alert"'), 'failure is announced as an alert');
  assert.ok(src.includes('{error ? ('), 'a late list error renders a banner once the list has loaded');
  assert.ok(src.includes('The last request failed. The token list below may be out of date.'), 'late error names the failure');
});
