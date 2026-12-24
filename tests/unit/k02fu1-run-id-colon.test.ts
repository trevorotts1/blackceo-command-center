/**
 * k02fu1-run-id-colon.test.ts (K02FU1): a run id with a colon in it opens the right campaign.
 * Run ids may hold colons, so a card's campaign id is never cut at one; the server
 * tells `<company id>:<run id>` from a run id that has a colon of its own.
 */
import './_isolated-db'; // must stay the first import that can reach the database

import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReactElement } from 'react';
import { findRunForCompany } from '../../src/app/api/funnel-runs/_lib';
import FunnelRunPage from '../../src/app/funnel-runs/[id]/page';
import { getDb } from '../../src/lib/db';
import { funnelCardHref } from '../../src/lib/funnel-card-link';
import { registerFunnelRun, type FunnelRun } from '../../src/lib/funnel-runs';

getDb();

function register(companyId: string, runId: string): FunnelRun {
  const made = registerFunnelRun(
    { companyId, locationId: 'location-a' },
    // The one id of a run that may not hold a colon is its campaign_run_id.
    { run_id: runId, request_key: `run:${runId}`, campaign_run_id: runId.replaceAll(':', '-') },
  );
  assert.ok(made.ok, JSON.stringify(made));
  return made.value;
}

const own = register('co-1', 'run-abc');
register('co-2', 'run-abc');
const withColons = register('co-1', 'run:2026:a');

test('K02FU1-A4 the own-company form of a run id finds the run, in that company only', () => {
  assert.deepEqual(findRunForCompany('co-1', 'co-1:run-abc'), own);
  // co-2 has a run-abc of its own, and still does not find one under co-1's name.
  assert.equal(findRunForCompany('co-2', 'co-1:run-abc'), null);
});

test('K02FU1-A5 the page behind "Open campaign" opens the run of the card, for both forms K01 writes', async () => {
  for (const [campaignId, run] of [['ufa-run:2026:a', withColons], ['ufa-co-1:run-abc', own]] as const) {
    // Next hands a page its part of the address still encoded.
    const id = String(funnelCardHref(campaignId)).split('/').pop()!;
    const page = (await FunnelRunPage({ params: Promise.resolve({ id }) })) as ReactElement<{ runId: string }>;
    assert.deepEqual(findRunForCompany('co-1', page.props.runId), run, campaignId);
  }
});
