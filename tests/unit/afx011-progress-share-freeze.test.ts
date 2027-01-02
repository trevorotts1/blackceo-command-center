/**
 * AFX-011 fix 7 (F35 step 4): share items on the progress page belong to the
 * episode in that guest's link. Once the first live render fills them, a poll
 * never swaps in another episode's caption or images.
 *
 * Runner: node --import tsx --test tests/unit/afx011-progress-share-freeze.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mergeShare } from '../../src/components/guest/progress/GuestProgressView';

const VIEW = path.resolve(
  __dirname,
  '..',
  '..',
  'src',
  'components',
  'guest',
  'progress',
  'GuestProgressView.tsx',
);

const EPISODE_A = {
  listenUrl: 'https://listen.example/show/episode-a',
  caption: 'Episode A\n\nListen: https://listen.example/show/episode-a',
  squareUrl: 'https://img.example/a-square.jpg',
  storyUrl: 'https://img.example/a-story.jpg',
};
const EPISODE_B = {
  listenUrl: 'https://listen.example/show/episode-b',
  caption: 'Episode B\n\nListen: https://listen.example/show/episode-b',
  squareUrl: 'https://img.example/b-square.jpg',
  storyUrl: 'https://img.example/b-story.jpg',
};
const EMPTY = { listenUrl: null, caption: null, squareUrl: null, storyUrl: null };

test('share items from the first live render are never replaced by another episode', () => {
  assert.deepEqual(mergeShare(EPISODE_A, EPISODE_B), EPISODE_A);
  assert.deepEqual(mergeShare(EPISODE_A, EMPTY), EPISODE_A);
  const afterTwoPolls = mergeShare(mergeShare(EPISODE_A, EPISODE_B), EMPTY);
  assert.deepEqual(afterTwoPolls, EPISODE_A);
});

test('an empty share area fills once, then stays', () => {
  assert.deepEqual(mergeShare(EMPTY, EPISODE_A), EPISODE_A);
  assert.deepEqual(mergeShare(mergeShare(EMPTY, EPISODE_A), EPISODE_B), EPISODE_A);
  assert.deepEqual(mergeShare(EMPTY, EMPTY), EMPTY);
});

test('the live receipt renders the share kit for the episode and the poll keeps it', async () => {
  const { default: GuestProgressView } = await import(
    '../../src/components/guest/progress/GuestProgressView'
  );
  const markup = renderToStaticMarkup(
    createElement(GuestProgressView, {
      token: 'tok_episode_a',
      initial: {
        showName: 'Test Show',
        hostName: 'Test Host',
        finished: true,
        steps: [
          { key: 'received', label: 'Received', state: 'done' },
          { key: 'in_production', label: 'In production', state: 'done' },
          { key: 'publishing', label: 'Publishing', state: 'done' },
          { key: 'ready', label: 'Ready', state: 'done' },
        ],
        live: true,
        share: EPISODE_A,
        deletion: { status: 'none', dueAt: null, deletedAt: null },
        help: null,
      },
    }),
  );
  assert.match(markup, /https:\/\/listen\.example\/show\/episode-a/);
  assert.match(markup, /https:\/\/img\.example\/a-square\.jpg/);
  assert.match(markup, /https:\/\/img\.example\/a-story\.jpg/);
  assert.doesNotMatch(markup, /episode-b/);

  const source = fs.readFileSync(VIEW, 'utf8');
  assert.match(source, /share: mergeShare\(prev\.share, next\.share\)/);
  assert.doesNotMatch(source, /setView\(next\)/);
});
