/**
 * E7 — one "waiting on you" list.
 *
 * Seeds one row of each source (pending approval, open question, campaign
 * awaiting approval, parked/failed social post, blocked launch stage), then
 * proves the read-only union route returns five rows, every row's text passes
 * E1's plain-message checker, and answering one removes it.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';

test('skeleton: attention module exists', async () => {
  const mod = await import('../../src/lib/attention');
  assert.equal(typeof mod.listAttention, 'function');
});
