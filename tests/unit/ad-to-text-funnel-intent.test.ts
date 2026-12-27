import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAdToTextIntent } from '../../src/lib/ad-to-text/intent.mjs';

test('only explicit Ad to Text funnel creation requests open a new draft', () => {
  for (const prompt of ['Build an Ad to Text funnel', 'Build me an ad-to-text funnel', 'Create an Ad2Text funnel']) {
    assert.deepEqual(parseAdToTextIntent(prompt), { verb: 'new' }, prompt);
  }
  for (const prompt of [
    'Build a funnel', 'Build an Ultimate Funnel', 'Create a Facebook ad with text overlay',
    'Build a Black Friday funnel', 'Build a landing page', 'Do not build an Ad to Text funnel',
    'Build an Ad to Text funnel and a landing page', 'Write copy that says “build an Ad to Text funnel”',
    'Open 87 funnel', 'Build a Text Me Now page funnel', 'Make the add the text funnel',
  ]) {
    assert.equal(parseAdToTextIntent(prompt), null, prompt);
  }
});
