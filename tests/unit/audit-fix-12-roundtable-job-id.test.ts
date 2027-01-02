/**
 * Audit fix 12 (1): a wrong job id on the Roundtable page shows a not-found
 * state and never falls back to the newest roundtable episode.
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/audit-fix-12-roundtable-job-id.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRoundtableJobParam } from '../../src/app/podcast/roundtable/job-param';

test('no job_id opens the newest roundtable episode', () => {
  assert.deepEqual(resolveRoundtableJobParam(undefined), { kind: 'newest' });
});

test('a valid job_id opens that episode', () => {
  assert.deepEqual(resolveRoundtableJobParam('pj_ABC123'), { kind: 'episode', jobId: 'pj_ABC123' });
  assert.deepEqual(resolveRoundtableJobParam('  pj_roundtable_1  '), { kind: 'episode', jobId: 'pj_roundtable_1' });
  assert.deepEqual(resolveRoundtableJobParam(['pj_first', 'pj_second']), { kind: 'episode', jobId: 'pj_first' });
});

test('a wrong job_id is invalid, never the newest episode', () => {
  for (const bad of ['', '   ', 'pj_', 'job-123', 'pj_bad/../x', ['pj_ok?', 'pj_other']]) {
    assert.deepEqual(resolveRoundtableJobParam(bad), { kind: 'invalid' }, `expected invalid for ${JSON.stringify(bad)}`);
  }
});

test('the page renders a not-found state for an invalid job_id', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'podcast', 'roundtable', 'page.tsx'), 'utf8');
  assert.ok(src.includes('Roundtable episode not found'), 'page names the not-found state');
  assert.ok(src.includes("jobParam.kind === 'invalid'"), 'page branches on an invalid job id');
});
