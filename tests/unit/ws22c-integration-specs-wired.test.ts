/**
 * tests/unit/ws22c-integration-specs-wired.test.ts — DEC8 WS22-c (K3)
 *
 * MUTATION TARGET: playwright.interview-lock.config.ts `testMatch`.
 *
 * The DEC6 phone walk-through skeleton shipped as
 * tests/integration/interview-walkthrough-phone.spec.ts and matched no config's
 * testMatch, so no CI job ever loaded it (the audit's "a second copy of the test
 * never runs"). This lock fails if that file stops matching the interview-lock
 * config again, and it keeps a written, exact list of the remaining specs that
 * no dedicated config runs.
 *
 * Run with: npm run test:unit  (or) node --import tsx --test this-file
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const INTEGRATION_DIR = path.join(REPO_ROOT, 'tests', 'integration');
const INTERVIEW_LOCK_CONFIG = path.join(REPO_ROOT, 'playwright.interview-lock.config.ts');

/**
 * Every playwright.*.config.ts that declares a testMatch (the dedicated
 * suites). Playwright accepts a RegExp literal OR a string glob, and this repo
 * uses both (playwright.prior-completion-proof.config.ts passes a plain string),
 * so both forms are parsed. A file with no testMatch is a catch-all, not a
 * dedicated suite, and is skipped.
 */
function dedicatedConfigPatterns(): { config: string; re: RegExp }[] {
  const out: { config: string; re: RegExp }[] = [];
  for (const name of fs.readdirSync(REPO_ROOT)) {
    if (!/^playwright\..*\.config\.ts$/.test(name)) continue;
    const src = fs.readFileSync(path.join(REPO_ROOT, name), 'utf-8');
    const asRegExp = src.match(/testMatch:\s*\/(.+)\/([a-z]*),/);
    if (asRegExp) {
      out.push({ config: name, re: new RegExp(asRegExp[1], asRegExp[2]) });
      continue;
    }
    const asString = src.match(/testMatch:\s*'([^']+)'/);
    if (asString) {
      // A string testMatch is an exact-file (or glob) selector: match the
      // basename literally, which is what Playwright does for a bare filename.
      const wanted = asString[1].replace(/^.*\//, '');
      out.push({ config: name, re: new RegExp('^' + wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') });
    }
  }
  return out;
}

function integrationSpecs(): string[] {
  return fs
    .readdirSync(INTEGRATION_DIR)
    .filter((f) => f.endsWith('.spec.ts'))
    .sort();
}

test('the DEC6 phone walk-through skeleton is loaded by the interview-lock config', () => {
  const specs = integrationSpecs();
  assert.ok(
    specs.includes('interview-walkthrough-phone.spec.ts'),
    'the skeleton file was renamed or deleted; this lock names the file the audit found unwired',
  );
  const lock = dedicatedConfigPatterns().find(
    (c) => c.config === 'playwright.interview-lock.config.ts',
  );
  assert.ok(lock, 'playwright.interview-lock.config.ts must declare a testMatch');
  assert.equal(
    lock.re.test('interview-walkthrough-phone.spec.ts'),
    true,
    'interview-walkthrough-phone.spec.ts must match the interview-lock testMatch (it ran nowhere before WS22-c)',
  );
});

test('the interview-lock testMatch covers exactly the three interview specs', () => {
  const lock = dedicatedConfigPatterns().find(
    (c) => c.config === 'playwright.interview-lock.config.ts',
  );
  assert.ok(lock);
  const matched = integrationSpecs().filter((f) => lock.re.test(f));
  assert.deepEqual(matched, [
    'interview-lock.spec.ts',
    'interview-phone-walkthrough.spec.ts',
    'interview-walkthrough-phone.spec.ts',
  ]);
});

test('no integration spec is left with no dedicated config, beyond the two the audit names', () => {
  // playwright.config.ts declares NO testMatch, so it is a catch-all that no CI
  // workflow invokes (grep .github/workflows: only test:e2e:* scripts run
  // Playwright). "Wired" therefore means "matches a dedicated testMatch".
  const patterns = dedicatedConfigPatterns().map((c) => c.re);
  const unwired = integrationSpecs().filter((f) => !patterns.some((re) => re.test(f)));
  // Named, not silently allowed: these predate DEC8 and are out of WS22-c's
  // scope (v4-smoke is the probe-and-skip smoke suite; migration-034 is a pure
  // DB test that only needs a Playwright runner). A third entry fails this test.
  assert.deepEqual(unwired, ['migration-034.spec.ts', 'v4-smoke.spec.ts']);
});

test('a string-form testMatch still counts as wiring', () => {
  const prior = dedicatedConfigPatterns().find(
    (c) => c.config === 'playwright.prior-completion-proof.config.ts',
  );
  assert.ok(prior, 'prior-completion-proof must count as a dedicated config (string testMatch)');
  assert.equal(prior.re.test('prior-completion-proof.spec.ts'), true);
  assert.equal(prior.re.test('v4-smoke.spec.ts'), false);
});

test('nothing was deleted: the integration directory keeps its spec set', () => {
  assert.deepEqual(integrationSpecs(), [
    'agent-navigation.spec.ts',
    'create-task.spec.ts',
    'home-dashboard-fault.spec.ts',
    'interview-lock.spec.ts',
    'interview-phone-walkthrough.spec.ts',
    'interview-walkthrough-phone.spec.ts',
    'migration-034.spec.ts',
    'my-ai-ceo-responsive.spec.ts',
    'prior-completion-proof.spec.ts',
    'v4-smoke.spec.ts',
  ]);
  assert.ok(fs.existsSync(INTERVIEW_LOCK_CONFIG));
});
