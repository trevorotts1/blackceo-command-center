/**
 * Audit fix 12 (4): the clip recorder keeps the recorded take, its captions
 * and the Saving button visible while the upload runs.
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/audit-fix-12-clip-uploading.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clipReviewVisible } from '../../src/app/podcast/questions/ClipRecorder';

test('the review block stays visible while uploading', () => {
  assert.equal(clipReviewVisible('recorded'), true);
  assert.equal(clipReviewVisible('uploading'), true);
  assert.equal(clipReviewVisible('idle'), false);
  assert.equal(clipReviewVisible('recording'), false);
});

test('the audio player, captions and Saving label live inside that block', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'podcast', 'questions', 'ClipRecorder.tsx'),
    'utf8'
  );
  const gateAt = src.indexOf('{clipReviewVisible(stage) ? (');
  assert.ok(gateAt !== -1, 'review block uses the recorded-or-uploading gate');
  const audioAt = src.indexOf('<audio controls src={previewUrl}');
  const captionsAt = src.indexOf('Captions for this clip');
  const savingAt = src.indexOf("'Saving...'");
  const blockEnd = src.indexOf(') : null}', gateAt);
  assert.ok(audioAt > gateAt && audioAt < blockEnd, 'audio player stays visible during upload');
  assert.ok(captionsAt > gateAt && captionsAt < blockEnd, 'captions stay visible during upload');
  assert.ok(savingAt > gateAt && savingAt < blockEnd, 'Saving label stays visible during upload');
  assert.ok(src.includes("setStage('uploading')"), 'upload runs in the uploading stage');
});
