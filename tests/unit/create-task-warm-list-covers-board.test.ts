/**
 * tests/unit/create-task-warm-list-covers-board.test.ts — ROW F8 regression lock.
 *
 * The create-task e2e flake (1 of 6 main runs, job 147249314629 on
 * 6ce3601f6b) was a FIRST-HIT ROUTE COMPILE landing inside a test's
 * assertion window: the workspace board fires `/api/health/deep` (its three
 * banners) and `/api/departments` (AgentsSidebar), neither of which was in
 * the suite's warm-up list. In the failing run the `/api/health/deep` compile
 * started at 06:06:45, the Save POST queued behind it, the 5s modal-close
 * check at create-task.spec.ts:748 expired, and the retry — routes now warm —
 * passed.
 *
 * This test is the structural lock: every board-render route that this spec's
 * warm-up loop must cover has to actually be in that loop, and each one must
 * still be referenced by the component that fires it (so deleting the fetch
 * is a deliberate, visible change, not a silent warm-list drift). Hermetic:
 * reads files only — no server, no browser, no DB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const SPEC = path.join(ROOT, 'tests/integration/create-task.spec.ts');

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

/** The warm-up loop's own lines (between `for (const path of [` and `]) {`). */
function warmList(): string {
  const spec = fs.readFileSync(SPEC, 'utf-8');
  const start = spec.indexOf('for (const path of [');
  assert.ok(start >= 0, 'the warm-up loop is gone from create-task.spec.ts');
  const end = spec.indexOf(']) {', start);
  assert.ok(end > start, 'the warm-up loop has no closing `]) {`');
  return spec.slice(start, end);
}

test('the board-render routes the first test window depends on are warmed before any test runs', () => {
  const warm = warmList();
  for (const route of ['/api/health/deep', '/api/departments']) {
    assert.ok(
      warm.includes(`'${route}'`),
      `${route} is not in the create-task warm-up list — its first-hit compile will land inside a test's assertion window (the 1-in-6 flake this suite exists to kill)`,
    );
  }
});

test('each warmed route is still fired by the component that made it necessary', () => {
  const firers: Array<[string, string]> = [
    ['src/components/skill6/PersonaGroundingBanner.tsx', '/api/health/deep'],
    ['src/components/skill6/BoardDriftBanner.tsx', '/api/health/deep'],
    ['src/components/anthology/BoardDriftBanner.tsx', '/api/health/deep'],
    ['src/components/AgentsSidebar.tsx', '/api/departments'],
  ];
  for (const [file, route] of firers) {
    assert.ok(
      read(file).includes(`fetch('${route}'`),
      `${file} no longer fetches ${route}; drop it from the warm list instead of leaving dead warm-up traffic`,
    );
  }
});
