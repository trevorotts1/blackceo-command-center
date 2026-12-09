/**
 * G6 (WS18-c) — the interview card says a failure plainly.
 *
 * Order G6: every Command Center screen that shows an error says it plainly.
 * WS22-a routed 25 sites through `plain-error.ts`; `interview/QuestionCard.tsx`
 * was the one file left, held for WS18-c. Before this fix `toFailure()` put the
 * server's own body on the screen:
 *
 *   message: data.message ?? data.error ?? 'Something went wrong saving that.'
 *
 * On a real 500 that is a file path, a snake_case reason code or the word "QC".
 * This test drives the REAL `submitInterviewAnswer` (never a re-implementation)
 * with a body full of machine text and proves the words returned pass
 * `checkPlainMessage` and carry none of it.
 *
 *   node --import tsx --test tests/unit/g6-questioncard-plain-error.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { submitInterviewAnswer } from '@/components/interview/QuestionCard';
import { checkPlainMessage } from '@/lib/plain-message';
import { INTERVIEW_QUESTIONS } from '@/lib/interview-questions';

const MACHINE =
  'Owner action required: QC failure is un-reroutable (/Users/trevor/.openclaw/workspace/dead.tsx) gateway_down';

const q = INTERVIEW_QUESTIONS[0];

const realFetch = globalThis.fetch;

function stubAnswer(status: number, body: unknown): () => void {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

/** The plain words, and a check that they carry no machine text. */
function assertPlain(text: string, where: string): void {
  assert.ok(text, `${where}: no message at all`);
  assert.ok(!text.includes('/Users/'), `${where}: leaks a file path: ${text}`);
  assert.ok(!text.includes('dead.tsx'), `${where}: leaks a file name: ${text}`);
  assert.ok(!text.includes('gateway_down'), `${where}: leaks a reason code: ${text}`);
  assert.ok(!/\bQC\b/.test(text), `${where}: uses the banned word "QC": ${text}`);
  const check = checkPlainMessage(text);
  assert.ok(check.ok, `${where}: fails checkPlainMessage: ${check.problems.join('; ')}`);
}

test('G6: a 500 whose body holds machine text says it plainly', async () => {
  const restore = stubAnswer(500, { error: 'answers_write_failed', message: MACHINE });
  try {
    const result = await submitInterviewAnswer({
      question: { id: q.id, prompt: q.prompt, section: q.section },
      value: 'A real answer',
    });
    assert.equal(result.ok, false, 'a 500 must surface as a failure');
    if (!result.ok) assertPlain(result.message, '500');
  } finally {
    restore();
  }
});

test('G6: a 400 whose body holds machine text says it plainly', async () => {
  const restore = stubAnswer(400, { error: 'invalid_request', detail: MACHINE });
  try {
    const result = await submitInterviewAnswer({
      question: { id: q.id, prompt: q.prompt, section: q.section },
      value: 'A real answer',
    });
    assert.equal(result.ok, false, 'a 400 must surface as a failure');
    if (!result.ok) assertPlain(result.message, '400');
  } finally {
    restore();
  }
});

test('G6: a 503 whose body holds machine text says it plainly', async () => {
  const restore = stubAnswer(503, { error: 'answer_not_saved', message: MACHINE });
  try {
    const result = await submitInterviewAnswer({
      question: { id: q.id, prompt: q.prompt, section: q.section },
      value: 'A real answer',
    });
    assert.equal(result.ok, false, 'a 503 must surface as a failure');
    if (!result.ok) {
      // 503 keeps its own fixed "we cannot reach your system" wording (GATE_UNAVAILABLE),
      // which is ours, not the server's. Prove the server body never reaches it.
      assert.ok(!result.message.includes('dead.tsx'), `503: leaks a file name: ${result.message}`);
      assert.ok(!result.message.includes('/Users/'), `503: leaks a file path: ${result.message}`);
      assert.ok(!result.message.includes('gateway_down'), `503: leaks a reason code: ${result.message}`);
      assert.ok(/\bQC\b/.test(result.message) === false, `503: uses the banned word "QC": ${result.message}`);
    }
  } finally {
    restore();
  }
});

test('G6: the card never feeds the server body into setError', async () => {
  // A scan of the file: the shape `setError(<response>.error|message|detail|note)`
  // and the `data.message ?? data.error` fallback are what leaked machine text.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const file = join(import.meta.dirname, '..', '..', 'src', 'components', 'interview', 'QuestionCard.tsx');
  const source = readFileSync(file, 'utf8');
  const raw = source
    .split('\n')
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(
      ({ line }) =>
        /data\.(error|message|detail|note)\s*\?\?/.test(line) ||
        /setError\(\s*(?:data|res|resp|response|body|json)\.(error|message|detail|note)\b/.test(line),
    )
    .map(({ line, n }) => `${n}: ${line}`);
  assert.deepEqual(raw, [], `raw server text on the interview card: ${raw.join(' | ')}`);
});
