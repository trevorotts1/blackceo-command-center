/**
 * tests/unit/dec6-delivery-proof.test.ts — DEC8 WS18 Step 1's own test.
 *
 * One case per check in `scripts/dec6-delivery-proof.ts`. Each case MUTATES the
 * one thing its check reads and proves the verdict moves — so no check can pass
 * by printing DELIVERED unconditionally (the false-green rule):
 *
 *   X-LINK / X-UX  a missing spec is UNREAD, never a pass.
 *   X-DONE         the fixture losing its `receiptCases` block is NOT DELIVERED;
 *                  a missing or invalid fixture is UNREAD.
 *   X-AM / CORE-16 / CORE-17 / CORE-20 / X-CUST
 *                  each decides on its OWN committed suite, so a deleted suite
 *                  file is UNREAD (a removed proof is not a pass).
 *   X-RV           a missing create-task spec is UNREAD.
 *   the printer    every verdict prints in the spec's exact shape.
 *
 * RACE SAFETY: the mutations run against a SCRATCH MIRROR of the file tree
 * (`DEC6_PROOF_REPO`), never the checkout — `npm run test:unit` runs files in
 * parallel, and mutating a shared file would red a neighbour mid-run.
 *
 * Every verdict assertion is about the file-presence fast paths, so no test
 * here spawns a server, a browser or a child test process. Hermetic: no DB,
 * no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type ProofModule = typeof import('../../scripts/dec6-delivery-proof');

const REPO = path.resolve(__dirname, '..', '..');
const MIRROR = fs.mkdtempSync(path.join(os.tmpdir(), 'dec6-proof-mirror-'));

/** The files a mirror needs for every check to look at them. */
const MIRRORED_FILES = [
  'tests/fixtures/interview-status-cases.json',
  'tests/unit/interview-receipt-completion.test.ts',
  'tests/unit/interview-status.test.ts',
  'tests/unit/interview-enrollment-window.test.ts',
  'tests/unit/wfc-cust-b-custom-departments-saved.test.ts',
  'tests/unit/ux-a-honest-interview-messages.test.ts',
  'tests/unit/core-18-morning-report.test.ts',
  'tests/unit/owner-morning-recommendations.test.ts',
  'tests/unit/owner-morning-report-cap.test.ts',
  'tests/unit/dec6-morning-report-truthful.test.ts',
  'tests/unit/core-16-four-line-report.test.ts',
  'tests/unit/core-17-two-owner-messages.test.ts',
  'tests/unit/core-20-head-names-and-morning-report.test.ts',
  'tests/integration/interview-phone-walkthrough.spec.ts',
  'tests/integration/create-task.spec.ts',
  'playwright.interview-lock.config.ts',
  'playwright.create-task.config.ts',
  'package.json',
];

let proof: ProofModule;
let mirrorFile: (rel: string) => string;

function mutate(rel: string, change: (full: string) => void, run: () => { verdict: string; detail: string }): void {
  const full = mirrorFile(rel);
  const saved = fs.readFileSync(full, 'utf8');
  try {
    change(full);
    run();
  } finally {
    fs.writeFileSync(full, saved);
  }
}

test.before(async () => {
  for (const rel of MIRRORED_FILES) {
    const to = path.join(MIRROR, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), to);
  }
  process.env.DEC6_PROOF_REPO = MIRROR;
  mirrorFile = (rel) => path.join(MIRROR, rel);
  proof = await import('../../scripts/dec6-delivery-proof');
});

test.after(() => {
  delete process.env.DEC6_PROOF_REPO;
  fs.rmSync(MIRROR, { recursive: true, force: true });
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

test('DEC6_PROOF_REPO really redirects every read (the mirror is not decorative)', () => {
  assert.equal(proof.repoRoot(), MIRROR);
  delete process.env.DEC6_PROOF_REPO;
  try {
    assert.equal(proof.repoRoot(), REPO);
  } finally {
    process.env.DEC6_PROOF_REPO = MIRROR;
  }
});

/* ─────────────────────────────── X-LINK / X-UX ─────────────────────────────── */

test('X-LINK (b) is UNREAD when a phone spec is missing, never DELIVERED', () => {
  mutate('tests/integration/interview-phone-walkthrough.spec.ts', (full) => fs.rmSync(full), () => {
    const result = proof.checkPhoneWalkthroughs('X-LINK');
    assert.equal(result.verdict, 'UNREAD');
    assert.match(result.detail, /missing file/);
  });
});

test('X-UX inherits a phone failure instead of passing over it', () => {
  mutate('tests/integration/interview-phone-walkthrough.spec.ts', (full) => fs.rmSync(full), () => {
    assert.equal(proof.checkUx('X-UX').verdict, 'UNREAD',
      'the phone half is a prerequisite, not a silent skip');
  });
});

/* ──────────────────────────────────── X-DONE ──────────────────────────────────── */

const FIXTURE = 'tests/fixtures/interview-status-cases.json';

test('X-DONE (a) is NOT DELIVERED when the shared fixture loses its receipt cases', () => {
  mutate(FIXTURE, (full) => {
    const fixture = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
    delete fixture.receiptCases;
    fs.writeFileSync(full, JSON.stringify(fixture, null, 2));
  }, () => {
    const result = proof.checkDoneFixture('X-DONE');
    assert.equal(result.verdict, 'NOT DELIVERED');
    assert.match(result.detail, /receiptCases/);
  });
});

test('X-DONE (a) is NOT DELIVERED when the fixture loses its state cases', () => {
  mutate(FIXTURE, (full) => {
    const fixture = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
    fixture.cases = [];
    fs.writeFileSync(full, JSON.stringify(fixture, null, 2));
  }, () => {
    assert.equal(proof.checkDoneFixture('X-DONE').verdict, 'NOT DELIVERED');
  });
});

test('X-DONE (a) is UNREAD when the fixture is not valid JSON', () => {
  mutate(FIXTURE, (full) => fs.writeFileSync(full, '{ not json'), () => {
    const result = proof.checkDoneFixture('X-DONE');
    assert.equal(result.verdict, 'UNREAD');
    assert.match(result.detail, /not valid JSON/);
  });
});

test('X-DONE (a) is UNREAD when the fixture file is gone', () => {
  mutate(FIXTURE, (full) => fs.rmSync(full), () => {
    assert.equal(proof.checkDoneFixture('X-DONE').verdict, 'UNREAD');
  });
});

/* ──────────────────── deleted suites, one case per unit item ──────────────────── */

const UNIT_ITEMS: Array<[string, () => { id: string; verdict: string; detail: string }, string]> = [
  ['X-AM', () => proof.checkMorningReport('X-AM'), 'tests/unit/core-18-morning-report.test.ts'],
  ['CORE-16', () => proof.checkFourLineReport('CORE-16'), 'tests/unit/core-16-four-line-report.test.ts'],
  ['CORE-17', () => proof.checkTwoOwnerMessages('CORE-17'), 'tests/unit/core-17-two-owner-messages.test.ts'],
  ['CORE-20', () => proof.checkOverview('CORE-20'), 'tests/unit/core-20-head-names-and-morning-report.test.ts'],
  ['X-CUST', () => proof.checkCustomDepartments('X-CUST'), 'tests/unit/wfc-cust-b-custom-departments-saved.test.ts'],
];

for (const [id, run, file] of UNIT_ITEMS) {
  test(`${id} is UNREAD when its committed suite file is deleted (a removed proof is not a pass)`, () => {
    mutate(file, (full) => fs.rmSync(full), () => {
      const result = run();
      assert.equal(result.verdict, 'UNREAD');
      assert.match(result.detail, /missing file/);
    });
  });
}

test('X-AM also needs the recommendations suite: deleting it is UNREAD', () => {
  mutate('tests/unit/owner-morning-recommendations.test.ts', (full) => fs.rmSync(full), () => {
    assert.equal(proof.checkMorningReport('X-AM').verdict, 'UNREAD');
  });
});

test('X-AM also needs the cap suite: deleting it is UNREAD', () => {
  mutate('tests/unit/owner-morning-report-cap.test.ts', (full) => fs.rmSync(full), () => {
    assert.equal(proof.checkMorningReport('X-AM').verdict, 'UNREAD');
  });
});

test('X-AM also needs the truth suite (ADDENDUM WS18-a): deleting it is UNREAD', () => {
  mutate('tests/unit/dec6-morning-report-truthful.test.ts', (full) => fs.rmSync(full), () => {
    const result = proof.checkMorningReport('X-AM');
    assert.equal(result.verdict, 'UNREAD');
    assert.match(result.detail, /missing file/);
  });
});

/* ───────────────────────────────────── X-RV ───────────────────────────────────── */

test('X-RV is UNREAD when the create-task spec is missing, never DELIVERED', () => {
  mutate('tests/integration/create-task.spec.ts', (full) => fs.rmSync(full), () => {
    const result = proof.checkReviewAreas('X-RV');
    assert.equal(result.verdict, 'UNREAD');
    assert.match(result.detail, /missing file/);
  });
});

/* ───────────────────── every check names real, committed files ───────────────────── */

test('every file the tool reads is committed, and npm run dec6:proof is wired', () => {
  for (const rel of MIRRORED_FILES) {
    assert.ok(fs.existsSync(path.join(REPO, rel)), `${rel} must be committed for the proof to read it`);
  }
  assert.ok(fs.existsSync(path.join(REPO, 'scripts', 'dec6-delivery-proof.ts')));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['dec6:proof'], 'npx tsx scripts/dec6-delivery-proof.ts');
});
