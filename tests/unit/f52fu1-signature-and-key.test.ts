/**
 * f52fu1-signature-and-key.test.ts — F52FU1, two small notes on F52's funnel routes.
 *
 *   F52FU1-A1  the webhook signature is compared with crypto.timingSafeEqual
 *   F52FU1-A3  a signature that differs only in length is refused without throwing;
 *              two recordQueuedCommand calls with one request key leave one row
 *   F52FU1-A4  a right signature is accepted, every wrong one refused; a repeat
 *              answers as it always did
 *
 * Both functions live in src/app/api/funnel-runs/_lib.ts.
 *
 * Run: node --import tsx --import ./tests/setup/no-owner-telegram.ts --import
 *      ./tests/setup/tmp-sandbox.ts --import ./tests/setup/no-real-launchctl.ts
 *      --test tests/unit/f52fu1-signature-and-key.test.ts
 */

import './_isolated-db'; // must stay the first import that can reach the database

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { queryAll } from '../../src/lib/db';
import {
  findQueuedCommandByKey,
  recordQueuedCommand,
  verifyWebhookSignature,
  type QueuedCommandMeta,
} from '../../src/app/api/funnel-runs/_lib';

const SECRET = 'f52fu1-fixture-secret';
const BODY = '{"event_id":"ev-1"}';
const RIGHT = crypto.createHmac('sha256', SECRET).update(BODY).digest('hex');
const otherDigit = (digit: string) => (digit === '0' ? '1' : '0');

function useSecret(t: TestContext): void {
  const before = process.env.WEBHOOK_SECRET;
  process.env.WEBHOOK_SECRET = SECRET;
  t.after(() => {
    if (before === undefined) delete process.env.WEBHOOK_SECRET;
    else process.env.WEBHOOK_SECRET = before;
  });
}

test('F52FU1-A1 the signature is compared with crypto.timingSafeEqual on two Buffers of one length', (t) => {
  useSecret(t);
  const compare = t.mock.method(crypto, 'timingSafeEqual');

  assert.equal(verifyWebhookSignature(RIGHT, BODY), true);
  assert.equal(verifyWebhookSignature(otherDigit(RIGHT[0]) + RIGHT.slice(1), BODY), false);

  assert.equal(compare.mock.callCount(), 2, 'both the right and the wrong one go through the constant-time compare');
  for (const call of compare.mock.calls) {
    const [left, right] = call.arguments as unknown as [Buffer, Buffer];
    assert.ok(Buffer.isBuffer(left) && Buffer.isBuffer(right));
    assert.equal(left.length, right.length);
  }
});

test('F52FU1-A3 a signature that differs only in length is refused without throwing', (t) => {
  useSecret(t);
  const cases: Array<[string, string]> = [
    ['one character short', RIGHT.slice(0, -1)],
    ['one character long', `${RIGHT}0`],
    ['twice as long', RIGHT + RIGHT],
    ['one character', RIGHT[0]],
    // As many characters as the right one, but one byte more: comparing character counts is not enough.
    ['same characters, more bytes', `${RIGHT.slice(0, -1)}é`],
  ];
  for (const [name, signature] of cases) assert.equal(verifyWebhookSignature(signature, BODY), false, name);
});

test('F52FU1-A4 a right signature is accepted, every wrong one refused, and no secret still means no check', (t) => {
  assert.equal(process.env.WEBHOOK_SECRET ?? '', '', 'this test starts without a secret');
  assert.equal(verifyWebhookSignature(null, BODY), true);

  useSecret(t);
  assert.equal(verifyWebhookSignature(RIGHT, BODY), true);
  assert.equal(verifyWebhookSignature(null, BODY), false);
  assert.equal(verifyWebhookSignature('', BODY), false);
  assert.equal(verifyWebhookSignature(RIGHT, `${BODY} `), false, 'another body');
  assert.equal(verifyWebhookSignature(RIGHT.toUpperCase(), BODY), false, 'capital letters');
  for (let i = 0; i < RIGHT.length; i += 1) {
    const wrong = RIGHT.slice(0, i) + otherDigit(RIGHT[i]) + RIGHT.slice(i + 1);
    assert.equal(verifyWebhookSignature(wrong, BODY), false, `digit ${i}`);
  }
});

/** What the actions route hands over: a retry has the same key and content and a new command id. */
function queued(companyId: string, requestKey: string, commandId: string): QueuedCommandMeta {
  return {
    company_id: companyId,
    location_id: 'location-a',
    run_id: 'run-a',
    request_key: requestKey,
    action: 'campaign.set_mode',
    fingerprint: 'fixture-fingerprint',
    command: {
      schema_version: '1.0',
      client_id: companyId,
      workspace_id: `${companyId}-ws`,
      location_id: 'location-a',
      run_id: 'run-a',
      command_id: commandId,
      request_key: requestKey,
      source_channel: 'command_center',
      principal: { kind: 'agent', id: 'operator:api' },
      binding_id: 'binding-a',
      action: 'campaign.set_mode',
      target: { kind: 'campaign', id: 'run-a' },
      expected_revision: 0,
      inputs: { working_mode: 'drive_it_myself' },
      approval_refs: [],
    },
  };
}

const queueIds = () =>
  queryAll<{ id: string }>("SELECT id FROM events WHERE type = 'funnel_command' ORDER BY rowid").map((row) => row.id);

test('F52FU1-A3 F52FU1-A4 two recordQueuedCommand calls with the same request key leave one row, the first', () => {
  const first = queued('company-a', 'key-1', 'cmd-first');
  assert.equal(recordQueuedCommand(first), undefined);
  assert.equal(recordQueuedCommand(queued('company-a', 'key-1', 'cmd-retry')), undefined, 'a repeat answers the same');
  assert.deepEqual(queueIds(), ['cmd-first']);
  assert.deepEqual(findQueuedCommandByKey('company-a', 'key-1'), first);

  // The key belongs to one company: another company, or another key, is another command.
  recordQueuedCommand(queued('company-b', 'key-1', 'cmd-other-company'));
  recordQueuedCommand(queued('company-a', 'key-2', 'cmd-other-key'));
  assert.deepEqual(queueIds(), ['cmd-first', 'cmd-other-company', 'cmd-other-key']);
});
