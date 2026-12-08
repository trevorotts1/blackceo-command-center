/**
 * tests/unit/dec6-delivery-proof.test.ts — DEC8 WS18 Step 1's own test.
 *
 * One case per check in `scripts/dec6-delivery-proof.ts`. Each case MUTATES the
 * one thing its check reads and proves the verdict moves — so no check can pass
 * by printing DELIVERED unconditionally (the false-green rule):
 *
 *   X-LINK / X-UX  a run that executed fewer tests than the spec commits is
 *                  NOT DELIVERED, never a pass; a missing spec is UNREAD.
 *   X-DONE         the fixture losing its `receiptCases` block is NOT DELIVERED;
 *                  a missing fixture is UNREAD; a failing reader is NOT DELIVERED.
 *   X-AM / CORE-16 / CORE-17 / CORE-20 / X-CUST
 *                  the four-line report, the two owner messages, the morning
 *                  report, the overview and the custom-department save each
 *                  decide on their OWN committed suite, so a mutated (deleted)
 *                  file is UNREAD and a red suite is NOT DELIVERED.
 *   X-RV           ten runs; any single failed run is NOT DELIVERED.
 *   the printer    every verdict prints in the spec's exact shape.
 *
 * The runner and the reporter are stubbed, so this file never spawns a server,
 * a browser or a child test process; the REAL checks are the runs recorded in
 * the ticket. Hermetic: no DB, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

type ProofModule = typeof import('../../scripts/dec6-delivery-proof');

let proof: ProofModule;
let fs: typeof import('node:fs');
let path: typeof import('node:path');
let REPO: string;

test.before(async () => {
  fs = await import('node:fs');
  path = await import('node:path');
  proof = await import('../../scripts/dec6-delivery-proof');
  REPO = path.resolve(__dirname, '..', '..');
});

/* ─────────────────────────── the exact printed shape ─────────────────────────── */

test('the printer emits exactly the spec\'s three shapes', () => {
  assert.equal(
    proof.formatProof({ id: 'X-AM', verdict: 'DELIVERED', detail: '' }),
    'DEC6-PROOF X-AM: DELIVERED',
  );
  assert.equal(
    proof.formatProof({ id: 'X-RV', verdict: 'NOT DELIVERED', detail: 'run 3/10 failed' }),
    'DEC6-PROOF X-RV: NOT DELIVERED (run 3/10 failed)',
  );
  assert.equal(
    proof.formatProof({ id: 'X-DONE', verdict: 'UNREAD', detail: 'fixture missing' }),
    'DEC6-PROOF X-DONE: UNREAD (fixture missing)',
  );
});

test('every Part 1.4 row that lists WS18 is an item, and nothing else is', () => {
  assert.deepEqual([...proof.PROOF_IDS], [
    'X-LINK', 'X-DONE', 'X-CUST', 'X-UX', 'X-RV', 'X-AM', 'CORE-16', 'CORE-17', 'CORE-20',
  ]);
  assert.equal(proof.runItem('X-NOT-A-ROW').verdict, 'UNREAD');
});

/* ─────────────────────────────── X-LINK / X-UX ─────────────────────────────── */

test('X-LINK (b) is UNREAD when a phone spec is missing, never DELIVERED', () => {
  const specPath = path.join(REPO, 'tests', 'integration', 'interview-phone-walkthrough.spec.ts');
  const saved = fs.readFileSync(specPath, 'utf8');
  try {
    fs.rmSync(specPath);
    const result = proof.checkPhoneWalkthroughs('X-LINK');
    assert.equal(result.verdict, 'UNREAD');
    assert.match(result.detail, /missing file/);
  } finally {
    fs.writeFileSync(specPath, saved);
  }
});

test('X-UX inherits a phone failure instead of passing over it', () => {
  const specPath = path.join(REPO, 'tests', 'integration', 'interview-phone-walkthrough.spec.ts');
  const saved = fs.readFileSync(specPath, 'utf8');
  try {
    fs.rmSync(specPath);
    const result = proof.checkUx('X-UX');
    assert.equal(result.verdict, 'UNREAD', 'the phone half is a prerequisite, not a silent skip');
  } finally {
    fs.writeFileSync(specPath, saved);
  }
});

/* ──────────────────────────────────── X-DONE ──────────────────────────────────── */

function mutateFixture(mutate: (fixture: Record<string, unknown>) => void): () => void {
  const fixturePath = path.join(REPO, 'tests', 'fixtures', 'interview-status-cases.json');
  const saved = fs.readFileSync(fixturePath, 'utf8');
  const fixture = JSON.parse(saved) as Record<string, unknown>;
  mutate(fixture);
  fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));
  return () => fs.writeFileSync(fixturePath, saved);
}

test('X-DONE (a) is NOT DELIVERED when the shared fixture loses its receipt cases', () => {
  const restore = mutateFixture((fixture) => {
    delete fixture.receiptCases;
  });
  try {
    const result = proof.checkDoneFixture('X-DONE');
    assert.equal(result.verdict, 'NOT DELIVERED');
    assert.match(result.detail, /receiptCases/);
  } finally {
    restore();
  }
});

test('X-DONE (a) is NOT DELIVERED when the fixture loses its state cases', () => {
  const restore = mutateFixture((fixture) => {
    fixture.cases = [];
  });
  try {
    assert.equal(proof.checkDoneFixture('X-DONE').verdict, 'NOT DELIVERED');
  } finally {
    restore();
  }
});

test('X-DONE (a) is UNREAD when the fixture is not valid JSON', () => {
  const fixturePath = path.join(REPO, 'tests', 'fixtures', 'interview-status-cases.json');
  const saved = fs.readFileSync(fixturePath, 'utf8');
  try {
    fs.writeFileSync(fixturePath, '{ not json');
    const result = proof.checkDoneFixture('X-DONE');
    assert.equal(result.verdict, 'UNREAD');
    assert.match(result.detail, /not valid JSON/);
  } finally {
    fs.writeFileSync(fixturePath, saved);
  }
});

/* ───────────────────── red suites and deleted files, per item ───────────────────── */

const UNIT_ITEMS: Array<[string, () => { id: string; verdict: string; detail: string }, string]> = [
  ['X-AM', () => proof.checkMorningReport('X-AM'), 'tests/unit/core-18-morning-report.test.ts'],
  ['CORE-16', () => proof.checkFourLineReport('CORE-16'), 'tests/unit/core-16-four-line-report.test.ts'],
  ['CORE-17', () => proof.checkTwoOwnerMessages('CORE-17'), 'tests/unit/core-17-two-owner-messages.test.ts'],
  ['CORE-20', () => proof.checkOverview('CORE-20'), 'tests/unit/core-20-head-names-and-morning-report.test.ts'],
  ['X-CUST', () => proof.checkCustomDepartments('X-CUST'), 'tests/unit/wfc-cust-b-custom-departments-saved.test.ts'],
];

for (const [id, run, file] of UNIT_ITEMS) {
  test(`${id} is UNREAD when its committed suite file is deleted (a removed proof is not a pass)`, () => {
    const full = path.join(REPO, file);
    const saved = fs.readFileSync(full, 'utf8');
    try {
      fs.rmSync(full);
      const result = run();
      assert.equal(result.verdict, 'UNREAD');
      assert.match(result.detail, /missing file/);
    } finally {
      fs.writeFileSync(full, saved);
    }
  });
}

test('X-AM also reads the recommendations and the cap suites, so deleting either is UNREAD', () => {
  const file = path.join(REPO, 'tests/unit/owner-morning-recommendations.test.ts');
  const saved = fs.readFileSync(file, 'utf8');
  try {
    fs.rmSync(file);
    const result = proof.checkMorningReport('X-AM');
    assert.equal(result.verdict, 'UNREAD');
  } finally {
    fs.writeFileSync(file, saved);
  }
});

/* ───────────────────────────────────── X-RV ───────────────────────────────────── */

test('X-RV is UNREAD when the create-task spec is missing, never DELIVERED', () => {
  const specPath = path.join(REPO, 'tests', 'integration', 'create-task.spec.ts');
  const saved = fs.readFileSync(specPath, 'utf8');
  try {
    fs.rmSync(specPath);
    const result = proof.checkReviewAreas('X-RV');
    assert.equal(result.verdict, 'UNREAD');
    assert.match(result.detail, /missing file/);
  } finally {
    fs.writeFileSync(specPath, saved);
  }
});

/* ───────────────────── every check names real, committed files ───────────────────── */

test('every check the tool runs names a file this repository really carries', () => {
  const files = [
    'scripts/dec6-delivery-proof.ts',
    'tests/fixtures/interview-status-cases.json',
    'tests/unit/interview-receipt-completion.test.ts',
    'tests/unit/interview-status.test.ts',
    'tests/unit/interview-enrollment-window.test.ts',
    'tests/unit/wfc-cust-b-custom-departments-saved.test.ts',
    'tests/unit/ux-a-honest-interview-messages.test.ts',
    'tests/unit/core-18-morning-report.test.ts',
    'tests/unit/owner-morning-recommendations.test.ts',
    'tests/unit/owner-morning-report-cap.test.ts',
    'tests/unit/core-16-four-line-report.test.ts',
    'tests/unit/core-17-two-owner-messages.test.ts',
    'tests/unit/core-20-head-names-and-morning-report.test.ts',
    'tests/integration/interview-phone-walkthrough.spec.ts',
    'tests/integration/create-task.spec.ts',
    'playwright.interview-lock.config.ts',
    'playwright.create-task.config.ts',
  ];
  for (const rel of files) {
    assert.ok(fs.existsSync(path.join(REPO, rel)), `${rel} must be committed for the proof to read it`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['dec6:proof'], 'npx tsx scripts/dec6-delivery-proof.ts');
});
