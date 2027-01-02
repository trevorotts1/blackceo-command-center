/**
 * AFX-011 fix 2 (F24 finish door): finishing is shown as done only after the
 * server confirms it. A refused or unanswered finish keeps the page open with
 * Retry finish, and the guest home calls the same finish door before the
 * receipt link is offered.
 *
 * Runner: node --import tsx --test tests/unit/afx011-voice-finish-confirm.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import VoiceRecorder, { finishConfirmed } from '../../src/components/guest/voice/VoiceRecorder';

const SRC = path.resolve(__dirname, '..', '..', 'src');

test('only a confirmed finish response counts as finished', () => {
  assert.equal(finishConfirmed(true, { ok: true, finished: true }), true);
  assert.equal(finishConfirmed(true, { ok: true }), false);
  assert.equal(finishConfirmed(true, { ok: false, finished: true }), false);
  assert.equal(finishConfirmed(true, null), false);
  assert.equal(finishConfirmed(false, { ok: true, finished: true }), false);
});

test('a stored sample is not shown as finished while the server has not confirmed', () => {
  const markup = renderToStaticMarkup(
    createElement(VoiceRecorder, {
      initialSampleState: 'ready',
      pagePath: '/guest/test/voice',
      receiptPath: '/guest/test/progress',
      consentLabel: 'I am 18 or older and I say yes',
      quietMessage: 'Move your phone closer and try again.',
      goalMinSeconds: 20,
      goalMaxSeconds: 30,
      minUsableSeconds: 10,
      maxRecordSeconds: 120,
    }),
  );
  assert.match(markup, /Finishing/);
  assert.doesNotMatch(markup, /Saved/);
  assert.doesNotMatch(markup, /Go to your receipt/);

  const recorderSource = fs.readFileSync(
    path.join(SRC, 'components', 'guest', 'voice', 'VoiceRecorder.tsx'),
    'utf8',
  );
  assert.match(recorderSource, /setPhase\(confirmed \? 'saved' : 'finish_failed'\)/);
  assert.match(recorderSource, /Retry finish/);

  const homeSource = fs.readFileSync(path.join(SRC, 'app', 'guest', '[token]', 'page.tsx'), 'utf8');
  assert.match(homeSource, /sendEvent\('interview_finished'/);
});
