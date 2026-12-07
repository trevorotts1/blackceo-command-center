/**
 * E1 — one plain-message builder and checker (every-channel report, section 3).
 *
 * Proof required by the unit: the five real messages rewritten in section 3
 * pass the checker, and the five "today" texts they replace fail it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlainMessage,
  checkPlainMessage,
  readingGrade,
} from '../../src/lib/plain-message';

// The five rewritten messages, copied verbatim from section 3 of the
// every-channel report. Made-up names only.
const REWRITTEN = [
  `"Spring sale email" is paused. Your Marketing helper is not turned on yet.
This is on our side, not yours. Your work is saved.

Best next step: let support fix it. Reply SUPPORT or tap Tell support.
Or: try once more. Reply RETRY or tap Try again.

Code: Q-4F2A91
`,
  `"Spring sale email" is done and ready for you to look at.
Nothing goes out until you say so. See it here: <link>

Best next step: if it looks good, reply YES.
Or: tell me what to change, in your own words.

Code: Q-7C10BE
`,
  `I could not save the task you just sent.
This is on our side. Support has been told. Nothing was lost but that one task.

Best next step: send it again in ten minutes.
Or: reply SUPPORT and we will call you.

Code: Q-1D88A0
`,
  `I can't start "Product video" yet. No video tool is turned on for your account.
Nothing was charged.

Best next step: let me use <recommended tool>. Reply YES.
Or: pick one yourself. Open Settings, then Models.
Or: reply SUPPORT and we will set it up.

Code: Q-93B2F4
`,
  `I can't make this week's pictures and videos yet.
Your picture account has 40 credits. This week needs about 120. Nothing was charged.

Best next step: add 80 credits at kie.ai, then reply DONE.
Or: reply SMALLER and I will make fewer pictures so it fits.
Or: reply WORDS ONLY and I will post without pictures.

Code: S57-PRE-0612
`,
];

// The five texts they replace, copied from the same report.
const TODAY = [
  `no_specialist_runtime / Next step: No OpenClaw runtime for "Marketing". Wire ~/.openclaw/agents/<dept-slug>/ to release this department.`,
  `Review needed: "Spring sale email" passed QC criteria and is waiting for your approval. Artifact ready: /opt/outbox/draft.md  Approve: PATCH http://cc.example.test/api/tasks/123 {"status":"done"}  Redo: PATCH http://cc.example.test/api/tasks/123 {"status":"in_progress"}`,
  `Command Center ingest failed on this box: schema out of date (...). A task was NOT captured. Restart the app / run migrations (npm run db:seed) and retry.`,
  `No sovereign model resolved for this task. Assign/approve a model (Settings → Models) to release it.`,
  `Kie.ai credits 40 below the required balance 120 (planned asset estimate x 2, floor 50); shortfall 80 credits`,
];

for (const [i, message] of REWRITTEN.entries()) {
  test(`rewritten message ${i + 1} passes every limit`, () => {
    const result = checkPlainMessage(message);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
  });
}

for (const [i, message] of TODAY.entries()) {
  test(`today text ${i + 1} fails`, () => {
    const result = checkPlainMessage(message);
    assert.equal(result.ok, false);
    assert.ok(result.problems.length > 0);
  });
}

test('the builder output passes the checker', () => {
  const built = buildPlainMessage({
    happened: '"Spring sale email" is paused. Your Marketing helper is not turned on yet.',
    why: 'This is on our side, not yours. Your work is saved.',
    best: { text: 'let support fix it', reply: 'SUPPORT', button: 'Tell support' },
    others: [{ text: 'try once more', reply: 'RETRY', button: 'Try again' }],
    code: 'Q-4F2A91',
  });
  const result = checkPlainMessage(built);
  assert.deepEqual(result.problems, []);
  assert.match(built, /^Best next step: /m);
  assert.match(built, /^Or: /m);
  assert.equal(built.trimEnd().split('\n').pop(), 'Code: Q-4F2A91');
});

test('the builder says "Nothing for you to do." when nothing is needed', () => {
  const built = buildPlainMessage({
    happened: 'Your weekly report is ready.',
    why: 'This is on our side and already handled.',
    code: 'Q-0A0A0A',
    nothingNeeded: true,
  });
  assert.match(built, /^Nothing for you to do\.$/m);
  assert.equal(checkPlainMessage(built).ok, true);
});

test('the checker names the cause it finds', () => {
  assert.deepEqual(
    checkPlainMessage('The gateway is up.\n\nBest next step: reply OK.\n\nCode: Q-1\n').problems.filter((p) => p.startsWith('banned word')),
    ['banned word: "gateway"'],
  );
  assert.ok(
    checkPlainMessage(
      'This sentence has far too many words in it to ever be read by a client who is in a hurry today.\n\nBest next step: reply OK.\n\nCode: Q-1\n',
    ).problems.some((p) => p.startsWith('sentence over 15 words')),
  );
  assert.ok(
    checkPlainMessage('A stopped task.\n\nBest next step: reply OK.\n\nCode: Q-1\n').ok === true,
  );
  assert.ok(
    checkPlainMessage('A stopped task.\n\nCode: Q-1\n').problems.some((p) => p.includes('ends without an action line')),
  );
});

test('reading grade is arithmetic on the text', () => {
  assert.ok(readingGrade('The cat sat on the mat. It was a good day.') <= 2);
  assert.ok(readingGrade('Notwithstanding the aforementioned irregularities, the implementation remains operational.') > 6);
});
