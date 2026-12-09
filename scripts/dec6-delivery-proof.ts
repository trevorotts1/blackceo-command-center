#!/usr/bin/env npx tsx
/**
 * scripts/dec6-delivery-proof.ts — DEC8 WS18 Step 1, the Command Center side.
 *
 * One check per row of SPEC-DEC8-ALL-FIXES.md Part 1.4 that lists WS18:
 *
 *   X-LINK (b)  the two phone walk-through tests
 *   X-DONE (a)  the shared fixture file: a receipt + interviewComplete:false
 *               reads COMPLETE in both repositories; the circle case (only
 *               `buildCompletedAt`) makes gate-status answer "open" and the
 *               interview page and the lock agree
 *   X-CUST      add a team, reload, still there; remove, reload, gone
 *   X-UX        the two phone walk-through tests + one test per message
 *   X-RV        the create-task browser test, 10 runs in a row
 *   X-AM        seeded tasks: the template + the plain-words checker; a second
 *               run the same local day sends nothing; 6:00 AM sends nothing;
 *               an empty day sends three lines; at most three recommendations;
 *               a dismissed one is not repeated
 *   CORE-16     the four-line report
 *   CORE-17     two owner messages per task, no SOP / Persona / Role
 *   CORE-20     the head's name and the latest morning report on the overview
 *
 * Every line is exactly one of
 *   DEC6-PROOF <ID>: DELIVERED
 *   DEC6-PROOF <ID>: NOT DELIVERED (<reason>)
 *   DEC6-PROOF <ID>: UNREAD (<what>)
 *
 * "Merged" is not "delivered": each check reads the behaviour, never the
 * merge. A browser check runs the repository's OWN committed spec through
 * Playwright; a suite that silently runs zero tests is NOT DELIVERED, never a
 * pass (the false-green rule in the spec's review bar).
 *
 * Usage:
 *   npm run dec6:proof                    every item
 *   npm run dec6:proof -- --item X-AM     one item
 *   npm run dec6:proof -- --json          one JSON object per line, plus text
 *
 * Exit code: 0 only when every requested item printed DELIVERED.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type Verdict = 'DELIVERED' | 'NOT DELIVERED' | 'UNREAD';

export interface ProofResult {
  id: string;
  verdict: Verdict;
  /** Plain reason for NOT DELIVERED / UNREAD; empty for DELIVERED. */
  detail: string;
}

export const PROOF_PREFIX = 'DEC6-PROOF';
export const PROOF_IDS = ['X-LINK', 'X-DONE', 'X-CUST', 'X-UX', 'X-RV', 'X-AM', 'CORE-16', 'CORE-17', 'CORE-20'] as const;

/** One printed line, exactly the spec's shape. */
export function formatProof(result: ProofResult): string {
  if (result.verdict === 'DELIVERED') return `${PROOF_PREFIX} ${result.id}: DELIVERED`;
  return `${PROOF_PREFIX} ${result.id}: ${result.verdict} (${result.detail})`;
}

/**
 * The repository root every check reads. A plain program uses the checkout it
 * sits in; a test may point it at a scratch copy, so no two suites can race on
 * one file tree.
 */
export function repoRoot(): string {
  const override = (process.env.DEC6_PROOF_REPO || '').trim();
  return override ? path.resolve(override) : path.resolve(__dirname, '..');
}

interface UnitRun {
  /** Every test the runner reported as passing. */
  passed: number;
  failed: number;
  skipped: number;
  /** The runner printed its own summary at all (it really ran this file). */
  reported: boolean;
  /** The raw tail, for a failure reason. */
  tail: string;
  /** The spawn itself worked and the runner reported a summary. */
  ran: boolean;
}

function nodeUnit(files: string[], env: Record<string, string> = {}): UnitRun {
  // The proof runs as a plain program (`npm run dec6:proof`). When its own unit
  // test drives a check from inside `node --test`, the runner's child marker
  // would make the nested run believe it is the same runner's child and never
  // start; strip it so the spawn behaves exactly like the real invocation.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const args = [
    '--import', 'tsx',
    '--import', './tests/setup/no-owner-telegram.ts',
    '--import', './tests/setup/tmp-sandbox.ts',
    '--test',
    ...files,
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: repoRoot(),
    encoding: 'utf8',
    timeout: 15 * 60_000,
    env: childEnv,
  });
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const reported = /^ℹ (?:tests|pass) \d+$/m.test(out);
  const count = (name: string): number => {
    const m = new RegExp(`^ℹ ${name} (\\d+)$`, 'm').exec(out);
    return m ? Number(m[1]) : 0;
  };
  return {
    passed: count('pass'),
    failed: count('fail'),
    skipped: count('skipped'),
    reported,
    tail: out.trim().split('\n').slice(-12).join('\n'),
    ran: res.error === undefined && res.status !== null && reported,
  };
}

/** True when the repo carries the committed file the check names. */
function present(...relPaths: string[]): string[] {
  return relPaths.filter((rel) => !fs.existsSync(path.join(repoRoot(), rel)));
}

/** A unit file that must exist and then pass every one of its own tests. */
function unitCheck(id: string, file: string, env: Record<string, string> = {}): ProofResult {
  const missing = present(file);
  if (missing.length) return { id, verdict: 'UNREAD', detail: `missing file: ${missing.join(', ')}` };
  const run = nodeUnit([file], env);
  if (!run.ran) return { id, verdict: 'UNREAD', detail: `runner reported nothing: ${run.tail.split('\n').pop() ?? ''}` };
  if (run.failed > 0) return { id, verdict: 'NOT DELIVERED', detail: `${run.failed} failing test(s): ${run.tail.replace(/\s+/g, ' ').slice(0, 400)}` };
  if (run.passed === 0) return { id, verdict: 'NOT DELIVERED', detail: 'the suite ran zero passing tests (a silent skip is not a pass)' };
  return { id, verdict: 'DELIVERED', detail: '' };
}

/**
 * Every file an item reads, present BEFORE any suite runs: a check missing one
 * of its proofs is UNREAD (never a pass, never a run on half its evidence).
 */
function requireFiles(id: string, files: string[]): ProofResult | null {
  const missing = present(...files);
  return missing.length ? { id, verdict: 'UNREAD', detail: `missing file: ${missing.join(', ')}` } : null;
}

function combine(id: string, results: ProofResult[]): ProofResult {
  const bad = results.find((r) => r.verdict === 'NOT DELIVERED');
  if (bad) return { id, verdict: 'NOT DELIVERED', detail: bad.id + ': ' + bad.detail };
  const unread = results.find((r) => r.verdict === 'UNREAD');
  if (unread) return { id, verdict: 'UNREAD', detail: unread.id + ': ' + unread.detail };
  return { id, verdict: 'DELIVERED', detail: '' };
}

/* ───────────── the browser checks (committed specs, real server) ───────────── */

interface PlaywrightRun {
  ran: boolean;
  /** Every `N passed` / `N failed` / `N skipped` line the reporter printed. */
  passed: number;
  failed: number;
  skipped: number;
  tail: string;
}

/**
 * Run a repo spec through Playwright, `runs` times, and count the tests it
 * actually executed. A run that executed nothing is a failure, never a pass.
 */
function playwrightRuns(args: {
  config: string;
  spec: string;
  runs: number;
  project?: string;
  env?: Record<string, string>;
}): { runs: PlaywrightRun[]; error?: string } {
  const out: PlaywrightRun[] = [];
  for (let i = 0; i < args.runs; i += 1) {
    const cli = [path.join(repoRoot(), 'node_modules', 'playwright', 'cli.js'), 'test', `--config=${args.config}`, args.spec];
    if (args.project) cli.push(`--project=${args.project}`);
    const res = spawnSync(process.execPath, cli, {
      cwd: repoRoot(),
      encoding: 'utf8',
      timeout: 30 * 60_000,
      env: { ...process.env, ...(args.env ?? {}) },
    });
    if (res.error) return { runs: out, error: `${String((res.error as Error).message ?? res.error)}` };
    const text = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    let passed = Number((/(\d+) passed/.exec(text) ?? [])[1] ?? 0);
    const failed = Number((/(\d+) failed/.exec(text) ?? [])[1] ?? 0);
    const skipped = Number((/(\d+) skipped/.exec(text) ?? [])[1] ?? 0);
    if (/(\d+) did not run/.test(text)) passed = 0;
    out.push({
      ran: passed + failed > 0,
      passed,
      failed,
      skipped,
      tail: text.trim().split('\n').slice(-15).join('\n'),
    });
  }
  return { runs: out };
}

function browserCheck(args: {
  id: string;
  config: string;
  spec: string;
  runs: number;
  project?: string;
  /** A run executing fewer than this many tests is silently narrowed. */
  minTests: number;
  env?: Record<string, string>;
}): ProofResult {
  const missing = present(args.config, args.spec);
  if (missing.length) return { id: args.id, verdict: 'UNREAD', detail: `missing file: ${missing.join(', ')}` };
  const { runs, error } = playwrightRuns(args);
  if (error) return { id: args.id, verdict: 'UNREAD', detail: `playwright did not start: ${error.slice(0, 300)}` };
  const failedRun = runs.find((r) => r.failed > 0);
  if (failedRun) {
    return { id: args.id, verdict: 'NOT DELIVERED', detail: `run ${runs.indexOf(failedRun) + 1}/${args.runs} failed: ${failedRun.tail.replace(/\s+/g, ' ').slice(0, 400)}` };
  }
  const thin = runs.find((r) => r.passed < args.minTests);
  if (thin) {
    return {
      id: args.id,
      verdict: 'NOT DELIVERED',
      detail: `run ${runs.indexOf(thin) + 1}/${args.runs} executed ${thin.passed} test(s), expected at least ${args.minTests} (${thin.skipped} skipped)`,
    };
  }
  return { id: args.id, verdict: 'DELIVERED', detail: '' };
}

/* ──────────────────────────────── the checks ──────────────────────────────── */

/** X-LINK (b): the two phone walk-throughs — the same spec on both phone profiles. */
export function checkPhoneWalkthroughs(id: string): ProofResult {
  const missing = requireFiles(id, [
    'playwright.interview-lock.config.ts',
    'tests/integration/interview-phone-walkthrough.spec.ts',
  ]);
  if (missing) return missing;
  const env = { INTERVIEW_LOCK_PRODUCTION: '0', CI: '' };
  const perPhone = ['webkit-iphone', 'chromium-pixel7'].map((project) =>
    browserCheck({
      id: `${id}:${project}`,
      config: 'playwright.interview-lock.config.ts',
      spec: 'tests/integration/interview-phone-walkthrough.spec.ts',
      runs: 1,
      project,
      minTests: 4,
      env,
    }),
  );
  return combine(id, perPhone);
}

/**
 * X-DONE (a): the SHARED fixture file, read by the repo's own two tests.
 * `interview-receipt-completion.test.ts` carries the receipt cases and the
 * buildCompletedAt-only circle; `interview-status.test.ts` is the second
 * reader of the same bytes. Both must pass, and the fixture file must still
 * carry both blocks (a deleted case is a narrowed check, not a pass).
 */
export function checkDoneFixture(id: string): ProofResult {
  const fixturePath = path.join(repoRoot(), 'tests', 'fixtures', 'interview-status-cases.json');
  if (!fs.existsSync(fixturePath)) return { id, verdict: 'UNREAD', detail: 'tests/fixtures/interview-status-cases.json is missing' };
  let fixture: { cases?: unknown; receiptCases?: unknown };
  try {
    fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as { cases?: unknown; receiptCases?: unknown };
  } catch (err) {
    return { id, verdict: 'UNREAD', detail: `fixture is not valid JSON: ${(err as Error).message}` };
  }
  if (!Array.isArray(fixture.cases) || fixture.cases.length === 0) {
    return { id, verdict: 'NOT DELIVERED', detail: 'the shared fixture carries no `cases` block' };
  }
  if (!Array.isArray(fixture.receiptCases) || fixture.receiptCases.length === 0) {
    return { id, verdict: 'NOT DELIVERED', detail: 'the shared fixture carries no `receiptCases` block (DONE-A/DONE-B receipt cases removed)' };
  }
  const doneMissing = requireFiles(id, [
    'tests/unit/interview-receipt-completion.test.ts',
    'tests/unit/interview-status.test.ts',
    'tests/unit/interview-enrollment-window.test.ts',
  ]);
  if (doneMissing) return doneMissing;
  const receipt = unitCheck(id, 'tests/unit/interview-receipt-completion.test.ts');
  if (receipt.verdict !== 'DELIVERED') return { ...receipt, id };
  const status = unitCheck(id, 'tests/unit/interview-status.test.ts');
  if (status.verdict !== 'DELIVERED') return { ...status, id };
  const window = unitCheck(id, 'tests/unit/interview-enrollment-window.test.ts');
  if (window.verdict !== 'DELIVERED') return { ...window, id };
  return { id, verdict: 'DELIVERED', detail: '' };
}

/** X-CUST: add a team, reload, still there; remove, reload, gone. */
export function checkCustomDepartments(id: string): ProofResult {
  return unitCheck(id, 'tests/unit/wfc-cust-b-custom-departments-saved.test.ts');
}

/** X-UX: the phone walk-throughs + one test per message. */
export function checkUx(id: string): ProofResult {
  const missing = requireFiles(id, [
    'tests/integration/interview-phone-walkthrough.spec.ts',
    'tests/unit/ux-a-honest-interview-messages.test.ts',
  ]);
  if (missing) return missing;
  const phones = checkPhoneWalkthroughs(id);
  if (phones.verdict !== 'DELIVERED') return phones;
  return unitCheck(id, 'tests/unit/ux-a-honest-interview-messages.test.ts');
}

/** X-RV: the create-task browser test, ten runs in a row. */
export function checkReviewAreas(id: string): ProofResult {
  const missing = requireFiles(id, ['playwright.create-task.config.ts', 'tests/integration/create-task.spec.ts']);
  if (missing) return missing;
  return browserCheck({
    id,
    config: 'playwright.create-task.config.ts',
    spec: 'tests/integration/create-task.spec.ts',
    runs: 10,
    minTests: 4,
  });
}

/** X-AM: the morning report's own behaviour, all cases in one file. */
export function checkMorningReport(id: string): ProofResult {
  const missing = requireFiles(id, [
    'tests/unit/core-18-morning-report.test.ts',
    'tests/unit/owner-morning-recommendations.test.ts',
    'tests/unit/owner-morning-report-cap.test.ts',
    // ADDENDUM WS18-a: the truth/visibility cases (converted-only naming line,
    // whole text stored, goals from every interview key, the overview finding
    // the report among 22,000 events, two owner channels).
    'tests/unit/dec6-morning-report-truthful.test.ts',
  ]);
  if (missing) return missing;
  const core = unitCheck(id, 'tests/unit/core-18-morning-report.test.ts');
  if (core.verdict !== 'DELIVERED') return { ...core, id };
  const recs = unitCheck(id, 'tests/unit/owner-morning-recommendations.test.ts');
  if (recs.verdict !== 'DELIVERED') return { ...recs, id };
  const cap = unitCheck(id, 'tests/unit/owner-morning-report-cap.test.ts');
  if (cap.verdict !== 'DELIVERED') return { ...cap, id };
  const truthful = unitCheck(id, 'tests/unit/dec6-morning-report-truthful.test.ts');
  if (truthful.verdict !== 'DELIVERED') return { ...truthful, id };
  return { id, verdict: 'DELIVERED', detail: '' };
}

/** CORE-16: the four-line report. */
export function checkFourLineReport(id: string): ProofResult {
  return unitCheck(id, 'tests/unit/core-16-four-line-report.test.ts');
}

/** CORE-17: two owner messages per task, no SOP / Persona / Role. */
export function checkTwoOwnerMessages(id: string): ProofResult {
  return unitCheck(id, 'tests/unit/core-17-two-owner-messages.test.ts');
}

/** CORE-20: the head's name and the latest morning report on the overview. */
export function checkOverview(id: string): ProofResult {
  return unitCheck(id, 'tests/unit/core-20-head-names-and-morning-report.test.ts');
}

export function runItem(id: string): ProofResult {
  switch (id) {
    case 'X-LINK': return checkPhoneWalkthroughs(id);
    case 'X-DONE': return checkDoneFixture(id);
    case 'X-CUST': return checkCustomDepartments(id);
    case 'X-UX': return checkUx(id);
    case 'X-RV': return checkReviewAreas(id);
    case 'X-AM': return checkMorningReport(id);
    case 'CORE-16': return checkFourLineReport(id);
    case 'CORE-17': return checkTwoOwnerMessages(id);
    case 'CORE-20': return checkOverview(id);
    default: return { id, verdict: 'UNREAD', detail: `unknown item id: ${id}` };
  }
}

function main(argv: string[]): number {
  const json = argv.includes('--json');
  const itemAt = argv.indexOf('--item');
  const requested = itemAt === -1 ? [...PROOF_IDS] : [argv[itemAt + 1] ?? ''];
  const unknown = requested.filter((id) => !(PROOF_IDS as readonly string[]).includes(id));
  if (unknown.length) {
    for (const id of unknown) console.log(formatProof({ id, verdict: 'UNREAD', detail: `unknown item id: ${id}` }));
    return 2;
  }
  const results: ProofResult[] = [];
  for (const id of requested) {
    const result = runItem(id);
    results.push(result);
    console.log(formatProof(result));
    if (json) console.log(JSON.stringify(result));
  }
  return results.every((r) => r.verdict === 'DELIVERED') ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
