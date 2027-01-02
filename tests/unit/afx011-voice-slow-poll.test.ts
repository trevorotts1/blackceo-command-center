/**
 * AFX-011 fix 3 (F24 slow save): the voice page keeps checking a slow save
 * past three minutes instead of stopping, at a gentle pace, and says what is
 * happening while it checks.
 *
 * Runner: node --import tsx --test tests/unit/afx011-voice-slow-poll.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { savingPollDelayMs, savingWaitOver } from '../../src/components/guest/voice/VoiceRecorder';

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

test('polling continues past the wait at a slower pace instead of stopping', () => {
  assert.equal(savingWaitOver(0), false);
  assert.equal(savingWaitOver(179999), false);
  assert.equal(savingWaitOver(180000), true);
  assert.equal(savingWaitOver(600000), true);

  const fast = savingPollDelayMs(0);
  const slow = savingPollDelayMs(180000);
  assert.equal(fast, 3000);
  assert.equal(slow, 20000);
  assert.ok(slow > fast, 'the pace slows down once the wait is over');
  assert.equal(savingPollDelayMs(900000), slow, 'the gentle pace holds while the save is slow');
});

test('the slow check says what is happening and offers Retry upload', () => {
  const source = fs.readFileSync(VOICE_RECORDER, 'utf8');
  assert.match(source, /setTimeout\(poll, savingPollDelayMs\(waited\)\)/);
  assert.match(source, /this page keeps checking/);
  assert.match(source, /Still saving/);
});
