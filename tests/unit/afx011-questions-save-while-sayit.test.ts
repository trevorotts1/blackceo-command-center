/**
 * AFX-011 fix 4 (F52 + F34): Save is off while Say it is recording or still
 * turning a spoken answer into text, so a late transcript can never land on
 * the next question.
 *
 * Runner: node --import tsx --test tests/unit/afx011-questions-save-while-sayit.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SAY_IT_MESSAGES } from '../../src/components/guest/questions/SayItButton';
import {
  canSaveAnswer,
  sayPhaseForStatus,
} from '../../src/components/guest/questions/GuestQuestionsFlow';

const FLOW = path.resolve(
  __dirname,
  '..',
  '..',
  'src',
  'components',
  'guest',
  'questions',
  'GuestQuestionsFlow.tsx',
);

test('the Say it status names recording and turning into text', () => {
  assert.equal(sayPhaseForStatus(SAY_IT_MESSAGES.recording), 'recording');
  assert.equal(sayPhaseForStatus(SAY_IT_MESSAGES.working), 'working');
  assert.equal(sayPhaseForStatus(null), 'idle');
  assert.equal(sayPhaseForStatus(SAY_IT_MESSAGES.noSpeech), 'idle');
});

test('Save is off while spoken words are recording or turning into text', () => {
  assert.equal(canSaveAnswer('idle', 'idle'), true);
  assert.equal(canSaveAnswer('error', 'idle'), true);
  assert.equal(canSaveAnswer('idle', 'working'), false);
  assert.equal(canSaveAnswer('idle', 'recording'), false);
  assert.equal(canSaveAnswer('saving', 'idle'), false);
  assert.equal(canSaveAnswer('saved', 'idle'), false);
});

test('the answer screen keeps Save off through the Say it status', () => {
  const source = fs.readFileSync(FLOW, 'utf8');
  assert.match(source, /onStatus=\{handleSayStatus\}/);
  assert.match(source, /const canSave = canSaveAnswer\(status, sayPhase\)/);
  assert.match(source, /disabled=\{!canSave\}/);
  assert.match(source, /if \(!question \|\| !canSaveAnswer\(status, sayPhase\)\) return;/);
});
