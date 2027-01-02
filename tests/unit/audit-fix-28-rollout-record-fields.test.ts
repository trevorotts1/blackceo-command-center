/**
 * Audit fix 28: the rollout record panel reads every field rollout_record.py
 * writes, including the newest engine, onboarding, Command Center, snapshot,
 * per-show channel, update outcome, record time and error fields. Records
 * without the new fields still show the fields they do have, with the honest
 * missing state the screen already uses, and the panel stays operator only
 * and read only.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-28-rollout-record-fields.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RolloutRecordContent } from '../../src/components/podcast/RolloutRecord';

function render(record: Record<string, unknown>): string {
  return renderToStaticMarkup(React.createElement(RolloutRecordContent, { record }));
}

function fieldValue(html: string, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<dt[^>]*>${escaped}</dt><dd[^>]*>([^<]*)</dd>`));
  return match ? match[1] : null;
}

const TIME_FIELD = /^.+ \(2027-01-0\d \d{2}:\d{2}:\d{2}\)$/;

test('a current record shows every field rollout_record.py writes', () => {
  const html = render({
    client_label: 'Test Client',
    business_name: 'Test Business',
    engine_version: 'v1.1.10',
    onboarding_version: 'v9.9.9',
    cc_version: 'v8.0.110',
    snapshot_version: 'snap-2027-01',
    snapshot_id: 'snapshot-id-0001',
    survey_version: 'survey-2',
    workflows: [
      { name: '01-podcast intake', status: 'Published' },
      { name: '02-podcast edit', status: 'Draft' },
    ],
    show_channel: { channel_id: 'chan-101', show_name: 'Test Show', source: 'destination.json' },
    show_channels: [
      { show_name: 'Test Show', channel_id: 'chan-101', env_key: '', source: 'destination.json', missing: false },
      { show_name: 'Second Show', channel_id: '', env_key: '', source: '', missing: true },
      { show_name: '', channel_id: 'chan-202', env_key: 'PODBEAN_PODCAST_ID', source: 'channel_setting', missing: false },
    ],
    cc_update: { state: 'ok', exit_code: 0, finished_at: '2027-01-01T21:30:00Z' },
    last_successful_update: '2027-01-01T20:00:00Z',
    recorded_at: '2027-01-01T22:00:00Z',
    errors: ['workflow read failed: http 500'],
  });

  assert.equal(fieldValue(html, 'Client'), 'Test Client');
  assert.equal(fieldValue(html, 'Business name'), 'Test Business');
  assert.equal(fieldValue(html, 'Engine version'), 'v1.1.10');
  assert.equal(fieldValue(html, 'Onboarding version'), 'v9.9.9');
  assert.equal(fieldValue(html, 'Command Center version'), 'v8.0.110');
  assert.equal(fieldValue(html, 'Snapshot version'), 'snap-2027-01');
  assert.equal(fieldValue(html, 'Snapshot ID'), 'snapshot-id-0001');
  assert.equal(fieldValue(html, 'Survey version'), 'survey-2');
  assert.equal(fieldValue(html, 'Show destination'), 'Test Show (chan-101)');

  const ccUpdate = fieldValue(html, 'Command Center update');
  assert.ok(ccUpdate !== null, 'Command Center update field is shown');
  assert.match(ccUpdate, /^ok, exit 0, .+ \(2027-01-0\d \d{2}:\d{2}:\d{2}\)$/);

  const lastUpdate = fieldValue(html, 'Last successful update');
  assert.ok(lastUpdate !== null && lastUpdate !== 'Not recorded');
  assert.match(lastUpdate, TIME_FIELD);

  const recorded = fieldValue(html, 'Recorded');
  assert.ok(recorded !== null && recorded !== 'Not recorded');
  assert.match(recorded, TIME_FIELD);

  assert.ok(html.includes('Show channels'), 'Show channels block is shown');
  assert.ok(html.includes('Test Show (chan-101)'));
  assert.ok(html.includes('Second Show (Not recorded)'));
  assert.ok(html.includes('PODBEAN_PODCAST_ID (chan-202)'));

  assert.ok(html.includes('01-podcast intake'));
  assert.equal(html.includes('02-podcast edit'), false, 'a Draft workflow is not active');

  assert.ok(html.includes('Read errors'), 'Read errors block is shown');
  assert.ok(html.includes('workflow read failed: http 500'));
});

test('a record from the older writer still shows and uses the honest missing state', () => {
  const html = render({
    client_label: 'Older Client',
    business_name: 'Older Business',
    snapshot_version: 'snap-old',
    snapshot_id: 'snapshot-old-0001',
    survey_version: 'survey-1',
    workflows: [{ name: '01-podcast intake', status: 'Published' }],
    show_channel: { channel_id: 'chan-old', show_name: 'Older Show', source: 'destination.json' },
    last_successful_update: '2027-01-01T20:00:00Z',
    recorded_at: '2027-01-01T20:05:00Z',
    errors: [],
  });

  assert.equal(fieldValue(html, 'Client'), 'Older Client');
  assert.equal(fieldValue(html, 'Business name'), 'Older Business');
  assert.equal(fieldValue(html, 'Snapshot version'), 'snap-old');
  assert.equal(fieldValue(html, 'Snapshot ID'), 'snapshot-old-0001');
  assert.equal(fieldValue(html, 'Survey version'), 'survey-1');
  assert.equal(fieldValue(html, 'Show destination'), 'Older Show (chan-old)');
  assert.ok(html.includes('01-podcast intake'));
  assert.ok(html.includes('Recorded'));

  for (const label of [
    'Engine version',
    'Onboarding version',
    'Command Center version',
    'Command Center update',
  ]) {
    assert.equal(fieldValue(html, label), 'Not recorded', `${label} keeps the honest missing state`);
  }
  assert.ok(html.includes('Show channels</div><p class="mt-1 text-caption text-gray-500">Not recorded.</p>'));
  assert.ok(html.includes('Read errors</div><p class="mt-1 text-caption text-gray-500">None recorded.</p>'));
});

test('an early record without the new fields still renders its known fields', () => {
  const html = render({
    client_label: 'Early Client',
    business_name: 'Early Business',
    survey_version: 'survey-0',
    show_channel: 'Early Show',
    last_successful_update: '2027-01-01T20:00:00Z',
    workflows: ['01-podcast intake'],
  });

  assert.equal(fieldValue(html, 'Client'), 'Early Client');
  assert.equal(fieldValue(html, 'Business name'), 'Early Business');
  assert.equal(fieldValue(html, 'Survey version'), 'survey-0');
  assert.equal(fieldValue(html, 'Show destination'), 'Early Show');
  assert.ok(html.includes('01-podcast intake'));

  for (const label of [
    'Engine version',
    'Onboarding version',
    'Command Center version',
    'Snapshot version',
    'Snapshot ID',
    'Command Center update',
    'Recorded',
  ]) {
    assert.equal(fieldValue(html, label), 'Not recorded', `${label} keeps the honest missing state`);
  }
  assert.ok(html.includes('Show channels</div><p class="mt-1 text-caption text-gray-500">Not recorded.</p>'));
  assert.ok(html.includes('Read errors</div><p class="mt-1 text-caption text-gray-500">Not recorded.</p>'));
});

test('the panel stays operator only and only reads the record', () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'podcast', 'RolloutRecord.tsx'),
    'utf8',
  );
  assert.match(source, /const \{ operator \} = isOperatorRequest\(await headers\(\)\);/);
  assert.match(source, /if \(!operator\) return null;/);
  assert.equal(
    /(writeFile|appendFile|createWriteStream|renameSync|unlinkSync|rmSync|mkdirSync)/.test(source),
    false,
    'the panel must only read the rollout record',
  );
});
