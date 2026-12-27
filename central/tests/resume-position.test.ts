import test from 'node:test';
import assert from 'node:assert/strict';
import { firstMissingPosition, reviewStep } from '../src/components/ad-to-text/interview';

const session: any = {
  lines: ['+12025550123'],
  calendars: [{ id: 'cal-1', name: 'Review', url: 'https://book.example/review' }],
  domain: 'page.example',
  draft: { answers: {}, step: 0, revision: 1, id: 'camp-1', status: 'Draft', prefix: 'ABCD' },
};
const shown = (answers: Record<string, string>) => ({
  ...answers,
  domain: answers.domain || session.domain,
  line: answers.line || session.lines[0],
  reentry: answers.reentry || 'once-per-campaign',
});

test('resume skips a completed saved step and lands on the next missing question', () => {
  const position = firstMissingPosition(0, shown({ offer: 'Review', facts: 'One fact', audience: 'Owners' }), session);
  assert.deepEqual(position, { step: 2, key: 'goal' });
});

test('resume keeps the first missing prompt within a partially answered saved step', () => {
  const position = firstMissingPosition(0, shown({ offer: 'Review' }), session);
  assert.deepEqual(position, { step: 0, key: 'facts' });
});

test('a chat-prefilled draft resumes on its first unanswered question', () => {
  const position = firstMissingPosition(0, shown({
    offer: 'Review', facts: 'One fact', audience: 'Owners', voice: 'Warm and friendly',
    objection: 'Gentle', timeZone: 'UTC', founder: 'Jordan',
  }), session);
  assert.deepEqual(position, { step: 2, key: 'goal' });
});

test('a draft with every answer goes to review instead of repeating an answered prompt', () => {
  const position = firstMissingPosition(0, shown({
    offer: 'Review', facts: 'One fact', audience: 'Owners', goal: 'guide', line: session.lines[0],
    draft: 'Can I learn more?', reply: 'Happy to help. What first name should I use?',
    voice: 'Warm and friendly', objection: 'Gentle', price: '$49',
    nextStep: 'Offer the review', destination: 'https://offer.example',
    timeZone: 'UTC', owner: 'Owner', backupOwner: 'Backup', style: '2',
    founder: 'Jordan', domain: 'page.example', path: '/review',
  }), session);
  assert.deepEqual(position, { step: reviewStep, key: 'review' });
});

test('resume clamps an out-of-range saved step', () => {
  assert.equal(firstMissingPosition(99, shown({ offer: 'Review' }), session).step, reviewStep);
  assert.equal(firstMissingPosition(-5, shown({ offer: 'Review' }), session).step, 0);
});
