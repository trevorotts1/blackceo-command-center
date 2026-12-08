/**
 * The 1200-character cap must never cost the owner the action line or the code.
 * Content is shortened (fewer items plus "and N more"), not cut from the end.
 */
import './_isolated-db';
import './_disable-qc';
import test from 'node:test';
import assert from 'node:assert/strict';
import { composeMorningReport, composeMorningReportUntruncated } from '../../src/lib/jobs/owner-morning-report';

type Input = Parameters<typeof composeMorningReport>[0];

function bigInput(): Input {
  const long = 'a very long plain sentence about the work that was finished for the client today';
  return {
    config: { companyName: 'Fixture Co', ownerFirstName: 'Pat', agentNames: null, ownerGoals: ['win ten new clients this quarter'] },
    local: { weekday: 'Monday', monthDay: 'December 7' },
    done: Array.from({ length: 9 }, (_, i) => ({
      department: 'Marketing', summary: `${long} ${i}`, where: 'the shared drive in the main folder', next: `${long} next ${i}`,
    })),
    working: Array.from({ length: 3 }, (_, i) => ({ department: 'Sales', title: `${long} ${i}` })),
    waiting: [] as Input['waiting'],
    stuck: 2,
    namingLine: true,
  };
}

test('over-long report keeps the action line and Code: MORNING, with an "and N more" line', () => {
  const input = bigInput();
  assert.ok(composeMorningReportUntruncated(input).length > 1200, 'fixture really exceeds the cap');
  const text = composeMorningReport(input);
  assert.ok(text.length <= 1200, `fits: ${text.length}`);
  assert.match(text, /Best next step: Reply here with the number you want first\.\n\nCode: MORNING\n$/);
  assert.match(text, /- And \d+ more on your dashboard\./);
});

test('even absurdly long items still end with the action line and the code', () => {
  const input = bigInput();
  input.config.companyName = 'x'.repeat(900);
  input.config.ownerGoals = ['y'.repeat(900)];
  const text = composeMorningReport(input);
  assert.ok(text.length <= 1200, `fits: ${text.length}`);
  assert.match(text, /Best next step: Reply here with the number you want first\.\n\nCode: MORNING\n$/);
});

test('a report that already fits is unchanged', () => {
  const input = bigInput();
  input.done = input.done.slice(0, 1);
  input.working = [];
  input.namingLine = false;
  assert.equal(composeMorningReport(input), composeMorningReportUntruncated(input));
});
