/**
 * CORE-19 — up to three CEO recommendations in the owner morning report.
 *
 *   • three good ideas appear numbered;
 *   • one missing its department is dropped;
 *   • a dismissed one is not repeated;
 *   • a timeout still sends the facts.
 *
 * Every send is a stub and the CEO call is a stand-in transport: no gateway is
 * contacted and no real message is sent. DATABASE_PATH is a throwaway file set
 * BEFORE `@/lib/db` is imported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core19-morning-'));
process.env.DATABASE_PATH = path.join(ROOT, 'mission-control.test.db');
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
process.env.DISABLE_QC_AUTO_SCORER = 'true';

type Jobs = typeof import('../../src/lib/jobs/owner-morning-report');
type Gateway = typeof import('../../src/lib/ceo-chat/gateway');
let jobs: Jobs;

const FACTS: Jobs['MorningReportFacts'] = {
  doneYesterday: [{ department: 'marketing-growth', done: 'Shipped the November newsletter', where: 'the board' }],
  workingOnNow: ['Writing three social posts'],
  waitingOnOwner: ['Approve the Q1 budget'],
  stuckCount: 1,
  ideas: ['Try a referral ask'],
};

const OWNER_CONTEXT =
  'Goal: reach $500,000 in sales in the next 12 months. Goal: open a second location in five years.';

/** A stand-in transport that yields the given reply text and then closes. */
function standIn(text: string | null, opts: { throwAfterTokens?: boolean } = {}): Gateway['ChatTransport'] {
  return {
    probe: async () => ({ up: true }),
    forward: async function* () {
      if (text === null) {
        yield { type: 'token', text: 'partial' };
        if (opts.throwAfterTokens) throw new Error('socket reset');
        yield { type: 'gateway_down', message: 'down' };
        return;
      }
      // Stream it in two pieces so the token accumulator is exercised.
      const half = Math.ceil(text.length / 2);
      yield { type: 'token', text: text.slice(0, half) };
      yield { type: 'token', text: text.slice(half) };
      yield { type: 'done' };
    },
  };
}

/** A transport that never answers — drives the deadline path. */
function hanging(): Gateway['ChatTransport'] {
  return {
    probe: async () => ({ up: true }),
    forward: async function* () {
      yield { type: 'token', text: 'thinking' };
      await new Promise((resolve) => setTimeout(resolve, 400));
    },
  };
}

const THREE_GOOD = [
  '1. goal: reach $500,000 in sales in the next 12 months | department: marketing-growth | first step: draft a 30-day email plan',
  '2. goal: keep every current client for another year | department: customer-success | first step: list the top 20 past clients',
  '3. goal: open a second location in five years | department: finance-legal | first step: build a one-page savings target',
  '4. goal: an extra idea over the cap | department: operations-delivery | first step: ignored',
].join('\n');

test.before(async () => {
  jobs = await import('../../src/lib/jobs/owner-morning-report');
});

test.after(() => {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only.
  }
});

/** Compose a facts-only body CORE-18 would send. */
function composeBody(facts: Jobs['MorningReportFacts']): string {
  return [
    'Good morning. Here is what happened yesterday.',
    `Done: ${facts.doneYesterday.map((d) => d.done).join('; ')}`,
    `Working on: ${facts.workingOnNow.join('; ')}`,
  ].join('\n');
}

test('three good ideas appear numbered in the sent report', async () => {
  const sent: string[] = [];
  const result = await jobs.runMorningRecommendationsStep({
    facts: FACTS,
    ownerContext: OWNER_CONTEXT,
    composeBody,
    send: (body) => sent.push(body),
    transport: standIn(THREE_GOOD),
    persist: false,
  });

  assert.equal(result.sent, true);
  assert.equal(result.recommendations.length, 3, 'the cap holds at the maximum, never 4');
  assert.equal(sent.length, 1, 'the report is sent exactly once');
  const body = sent[0];
  assert.match(body, /Done: Shipped the November newsletter/, 'the facts are still there');
  assert.match(body, /^1\. .* — .*: /m);
  assert.match(body, /^2\. .* — .*: /m);
  assert.match(body, /^3\. .* — .*: /m);
  assert.doesNotMatch(body, /an extra idea over the cap/, 'a fourth idea is never shown');
  assert.doesNotMatch(body, /draft a 30-day email plan.*draft a 30-day email plan/);
});

test('a recommendation missing its department is dropped', async () => {
  const reply = [
    '1. goal: reach $500,000 in sales in the next 12 months | department: marketing-growth | first step: draft a 30-day email plan',
    '2. goal: reach $500,000 in sales in the next 12 months | first step: list the top 20 past clients',
    '3. goal: open a second location in five years | department: finance-legal | first step: build a one-page savings target',
  ].join('\n');

  const kept = await jobs.generateMorningRecommendations({
    facts: FACTS,
    ownerContext: OWNER_CONTEXT,
    transport: standIn(reply),
    persist: false,
  });

  assert.equal(kept.length, 2);
  assert.ok(!kept.some((r) => r.firstStep.includes('top 20 past clients')), 'the incomplete line is gone');
  assert.ok(kept.every((r) => r.goal && r.department && r.firstStep));
});

test('a dismissed recommendation is not repeated, and the others are saved', async () => {
  const { run: dbRun } = await import('../../src/lib/db');
  dbRun(`DELETE FROM recommendations`);
  dbRun(
    `INSERT INTO recommendations (id, department_id, category, title, description, status)
     VALUES ('old-1', 'marketing-growth', 'try', 'reach $500,000 in sales in the next 12 months', 'x', 'dismissed')`,
  );

  const kept = await jobs.generateMorningRecommendations({
    facts: FACTS,
    ownerContext: OWNER_CONTEXT,
    transport: standIn(THREE_GOOD),
    persist: true,
  });

  // The first line named the dismissed goal and is gone; two remain.
  assert.equal(kept.length, 2);
  assert.ok(!kept.some((r) => r.department === 'marketing-growth'), 'the dismissed goal is never repeated');

  const rows = (await import('../../src/lib/db')).queryAll<{ title: string; status: string }>(
    `SELECT title, status FROM recommendations`,
  );
  const saved = rows.filter((r) => r.status === 'pending');
  assert.equal(saved.length, 2, 'each kept recommendation is saved once');
});

test('a timeout still sends the facts, without recommendations', async () => {
  const sent: string[] = [];
  const result = await jobs.runMorningRecommendationsStep({
    facts: FACTS,
    ownerContext: OWNER_CONTEXT,
    composeBody,
    send: (body) => sent.push(body),
    transport: hanging(),
    timeoutMs: 20,
    persist: false,
  });

  assert.equal(result.sent, true);
  assert.equal(result.recommendations.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0], composeBody(FACTS), 'the body is the facts-only body, byte for byte');
});

test('a gateway-down or thrown stream still sends the facts', async () => {
  for (const transport of [standIn(null), standIn(null, { throwAfterTokens: true })]) {
    const sent: string[] = [];
    const result = await jobs.runMorningRecommendationsStep({
      facts: FACTS,
      ownerContext: OWNER_CONTEXT,
      composeBody,
      send: (body) => sent.push(body),
      transport,
      persist: false,
    });
    assert.equal(result.recommendations.length, 0);
    assert.equal(sent[0], composeBody(FACTS));
  }
});

test('no owner context means no model call and a facts-only report', async () => {
  let calls = 0;
  const counting: Gateway['ChatTransport'] = {
    probe: async () => ({ up: true }),
    forward: async function* () {
      calls += 1;
      yield { type: 'done' };
    },
  };
  const kept = await jobs.generateMorningRecommendations({
    facts: FACTS,
    ownerContext: '   ',
    transport: counting,
  });
  assert.equal(calls, 0);
  assert.deepEqual(kept, []);
});
