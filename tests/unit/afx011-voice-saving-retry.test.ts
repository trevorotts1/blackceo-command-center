/**
 * AFX-011 fix 1 (F24 + F53 step 8): when the cloud save of a voice recording
 * does not finish, the guest is never left on Saving with nothing to do. Once
 * the wait is over the page says so in plain words and offers Retry upload:
 * the take in memory is sent again, and a guest who returned to the page (no
 * take in memory) goes back to the recorder.
 *
 * Runner: node --import tsx --test tests/unit/afx011-voice-saving-retry.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import VoiceRecorder, {
  retryUploadAction,
  savingWaitOver,
  shouldOfferRetryUpload,
} from '../../src/components/guest/voice/VoiceRecorder';

const VOICE_RECORDER = path.resolve(
  __dirname,
  '..',
  '..',
  'src',
  'components',
  'guest',
  'voice',
  'VoiceRecorder.tsx',
);

function recorderProps(initialSampleState: 'none' | 'uploaded' | 'ready' | 'failed') {
  return {
    initialSampleState,
    pagePath: '/guest/test/voice',
    receiptPath: '/guest/test/progress',
    consentLabel: 'I am 18 or older and I say yes',
    quietMessage: 'Move your phone closer and try again.',
    goalMinSeconds: 20,
    goalMaxSeconds: 30,
    minUsableSeconds: 10,
    maxRecordSeconds: 120,
  };
}

test('Retry upload appears on the saving screen once the wait is over', () => {
  assert.equal(shouldOfferRetryUpload('saving', true), true);
  assert.equal(shouldOfferRetryUpload('saving', false), false);
  assert.equal(shouldOfferRetryUpload('uploading', true), false);
  assert.equal(shouldOfferRetryUpload('upload_failed', true), false);
  assert.equal(savingWaitOver(179999), false);
  assert.equal(savingWaitOver(180000), true);
});

test('Retry upload sends the take in memory again, or goes back to the recorder', () => {
  assert.equal(retryUploadAction(true), 'upload');
  assert.equal(retryUploadAction(false), 'record');
});

test('a guest returning to an uploaded sample sees Saving and the page keeps the retry path', () => {
  const markup = renderToStaticMarkup(createElement(VoiceRecorder, recorderProps('uploaded')));
  assert.match(markup, /Saving/);
  assert.doesNotMatch(markup, /Go to your receipt/);

  const source = fs.readFileSync(VOICE_RECORDER, 'utf8');
  assert.match(source, /shouldOfferRetryUpload\(phase, savingLong\)/);
  assert.match(source, /Retry upload/);
  assert.match(source, /onClick=\{retrySaving\}/);
  assert.match(source, /upload\(clipBlob\)/);
});
