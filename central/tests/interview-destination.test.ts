import test from 'node:test';
import assert from 'node:assert/strict';
import { activeAnswers, firstMissing, sameBranch, issueAt, promptIssue, promptsAt, questionAt, steps } from '../src/components/ad-to-text/interview';

const session = {
  lines: ['+12025550123'],
  calendars: [{ id: 'cal-one', name: 'Review', url: 'https://book.example.test/review' }],
  domain: 'page.example.test',
} as any;

const complete = {
  offer: 'Review', facts: 'One session', audience: 'Owners', line: '+12025550123',
  draft: 'Can I learn more?', reply: 'I can help.', voice: 'Warm', objection: 'Gentle',
  founder: 'Sam', domain: 'page.example.test', path: '/review', style: '2',
  owner: 'Owner', backupOwner: 'Backup', timeZone: 'America/New_York', reentry: 'once-per-campaign',
  calendarId: 'cal-one', bookingLink: 'https://book.example.test/review',
  question: 'Do you have a team?', qualifyingAnswer: 'Two or more', crmField: 'Team size', qualifyPositiveValues: '2 to 5\n6 or more', stage: 'Qualified', nextStep: 'Offer a call',
  price: '$49', terms: 'Monthly', destination: 'https://offer.example.test/checkout',
  paymentSource: 'Orders', successEvent: 'Order paid',
};

test('all eleven main steps exist and the two alternate clips map to their goals', () => {
  assert.equal(steps.length, 11);
  assert.equal(steps[8].id, 'destination');
  assert.equal(steps[8].next, 'style');
  assert.equal(questionAt(8, 'book').id, 'destination');
  assert.equal(questionAt(8, 'qualify').id, 'qualify');
  assert.equal(questionAt(8, 'guide').id, 'sale');
  assert.equal(questionAt(8, 'close').id, 'sale');
  for (const goal of ['book', 'qualify', 'guide', 'close']) {
    const branch = questionAt(8, goal);
    assert.equal(branch.next, 'style', goal + ' branch must return to the style step');
    assert.ok(branch.script && branch.assetKey.endsWith('/' + branch.id));
  }
});

test('missing or unknown goal never selects an alternate clip', () => {
  for (const goal of [undefined, '', 'unknown']) {
    const branch = questionAt(8, goal);
    assert.equal(branch.id, 'destination');
    assert.equal(branch.assetKey, 'ad-to-text/guide/r2/destination');
    assert.match(branch.title, /calendar/i);
  }
});

test('each goal collects its own destination fields alongside shared owner fields', () => {
  const expected: Record<string, string[]> = {
    book: ['calendarId', 'bookingLink', 'timeZone', 'owner', 'backupOwner', 'helpContact', 'handoverLanguages'],
    qualify: ['question', 'qualifyingAnswer', 'crmField', 'qualifyPositiveValues', 'qualifyDisqualifyingValues', 'stage', 'nextStep', 'timeZone', 'owner', 'backupOwner', 'helpContact', 'handoverLanguages'],
    guide: ['price', 'nextStep', 'destination', 'timeZone', 'owner', 'backupOwner', 'helpContact', 'handoverLanguages'],
    close: ['price', 'terms', 'destination', 'paymentSource', 'successEvent', 'timeZone', 'owner', 'backupOwner', 'helpContact', 'handoverLanguages'],
  };
  for (const [goal, prompts] of Object.entries(expected)) {
    const answers = { ...complete, goal };
    assert.deepEqual(promptsAt(8, answers), prompts);
    for (const key of prompts) assert.equal(promptIssue(8, key, answers, session), undefined, goal + '/' + key);
    assert.equal(issueAt(8, answers, session), undefined);
  }
});

test('qualification needs exact positive values, allows blank exclusions and drops stale mappings on goal changes', () => {
  const answers = { ...complete, goal: 'qualify', qualifyDisqualifyingValues: '' };
  assert.equal(firstMissing(8, { ...answers, qualifyPositiveValues: '' }, session), 'qualifyPositiveValues');
  assert.equal(firstMissing(8, answers, session), undefined);
  for (const key of ['qualifyPositiveValues', 'qualifyDisqualifyingValues']) {
    assert.ok(promptIssue(8, key, { ...answers, [key]: '2 to 5\n*' }, session));
    assert.equal(activeAnswers(answers)[key], answers[key as keyof typeof answers]);
    assert.equal(activeAnswers({ ...answers, goal: 'guide' })[key], undefined);
  }
});

test('only a destination cursor for the same goal can be resumed', () => {
  const history = [0, 4, 8, 9, 8, 10];
  assert.deepEqual(history.filter(step => sameBranch(step, 'book', 'guide')), [0, 4, 9, 10]);
  assert.equal(sameBranch(8, 'close', 'guide'), false);
  assert.equal(sameBranch(8, 'qualify', 'qualify'), true);
  assert.equal(sameBranch(8, undefined, 'book'), false);
  assert.equal(sameBranch(4, undefined, 'book'), true);
});

test('review respects the current pilot permission and only booking needs a named zone', () => {
  const profile = { ...complete, goal: 'guide', timeZone: '+05:30', reentry: 'pilot-every-message' };
  assert.ok(promptIssue(11, 'review', profile, session));
  assert.equal(promptIssue(11, 'review', profile, { ...session, pilotEveryMessage: true }), undefined);
  assert.equal(promptIssue(8, 'timeZone', profile, session), undefined);
  assert.ok(promptIssue(8, 'timeZone', { ...profile, timeZone: '+28:00' }, session));
  assert.ok(promptIssue(8, 'timeZone', { ...profile, goal: 'book' }, session));
});
