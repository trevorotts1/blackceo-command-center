import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSavedSmsReplyTrigger,
  savedSmsTriggerMatches,
  smsMessageTypeId,
} from '../../src/lib/ad-to-text/sms-trigger';

const LINE = '+12025550123';
const CONTACT = 'fixture-contact-a';

function trigger(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Customer Replied',
    type: 'customer_reply',
    active: false,
    conditions: [
      { operator: '==', field: 'message.type', value: 2, title: 'Reply channel', type: 'select' },
      { operator: 'string-contains-any-of', field: 'message.body', value: ['464U-'], title: 'Message body', type: 'string', id: 'message-body' },
    ],
    ...overrides,
  };
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    type: 'InboundMessage',
    locationId: 'fixture-location',
    contactId: CONTACT,
    conversationId: 'fixture-conversation',
    messageId: 'fixture-message',
    direction: 'inbound',
    messageType: 'TYPE_CUSTOM_SMS',
    messageTypeId: 20,
    messageTypeString: 'TYPE_CUSTOM_SMS',
    body: '464U- synthetic reference',
    dateAdded: '2026-12-26T00:00:00.000Z',
    from: '+12025550100',
    to: LINE,
    ...overrides,
  };
}

const scope = { receivingNumber: LINE, pilotContactIds: [CONTACT], locationId: 'fixture-location' };

test('smsMessageTypeId maps both documented SMS spellings to the same SMS reply channel', () => {
  assert.equal(smsMessageTypeId({ messageType: 'SMS' }), 2);
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_SMS' }), 2);
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_CUSTOM_SMS' }), 20);
  assert.equal(smsMessageTypeId({ messageType: 'CUSTOM_SMS' }), 20);
  assert.equal(smsMessageTypeId({ messageTypeId: 2 }), 2);
  assert.equal(smsMessageTypeId({ messageTypeId: 20 }), 20);
  assert.equal(smsMessageTypeId({ type: 20 }), 20);
  assert.equal(smsMessageTypeId({ messageType: 'SMS', messageTypeId: 2, messageTypeString: 'TYPE_SMS' }), 2);
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_CUSTOM_SMS', messageTypeId: 20, messageTypeString: 'TYPE_CUSTOM_SMS' }), 20);
});

test('smsMessageTypeId accepts the observed null optional fields without inventing a type', () => {
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_CUSTOM_SMS', messageTypeId: null, messageTypeString: null }), 20);
  assert.equal(smsMessageTypeId({ messageTypeId: null, messageTypeString: null }), null);
});

test('smsMessageTypeId fails closed for unknown, non-SMS and conflicting type fields', () => {
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_EMAIL' }), null);
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_FACEBOOK' }), null);
  assert.equal(smsMessageTypeId({ messageTypeId: 3 }), null);
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_EMAIL', messageTypeId: 2 }), null);
  assert.equal(smsMessageTypeId({ messageType: 'TYPE_CUSTOM_SMS', messageTypeId: 2 }), null);
  assert.equal(smsMessageTypeId({ messageType: 'SMS', messageTypeId: 20 }), null);
  assert.equal(smsMessageTypeId({}), null);
  assert.equal(smsMessageTypeId(null), null);
});

test('the webhook event string type "InboundMessage" is not treated as a message type', () => {
  assert.equal(smsMessageTypeId({ type: 'InboundMessage', messageType: 'TYPE_CUSTOM_SMS' }), 20);
  assert.equal(smsMessageTypeId({ type: 'InboundMessage' }), null);
});

test('parseSavedSmsReplyTrigger accepts only the reviewed customer_reply shape', () => {
  const parsed = parseSavedSmsReplyTrigger(trigger());
  assert.deepEqual(parsed, { channel: 'SMS', savedChannelValue: 2, bodyContainsAnyOf: ['464U-'] });

  assert.equal(parseSavedSmsReplyTrigger(trigger({ name: 'Other' })), null);
  assert.equal(parseSavedSmsReplyTrigger(trigger({ type: 'contact_created' })), null);
  assert.equal(parseSavedSmsReplyTrigger(trigger({
    conditions: [
      { operator: '==', field: 'message.type', value: 20 },
      { operator: 'string-contains-any-of', field: 'message.body', value: ['464U-'] },
    ],
  })), null);
  assert.equal(parseSavedSmsReplyTrigger(trigger({
    conditions: [
      { operator: '==', field: 'message.type', value: 2 },
      { operator: 'string-contains-any-of', field: 'message.body', value: ['464U-'] },
      { operator: '==', field: 'message.channel', value: 'SMS' },
    ],
  })), null);
  assert.equal(parseSavedSmsReplyTrigger(trigger({
    conditions: [
      { operator: '==', field: 'message.type', value: 2 },
      { operator: 'contains', field: 'message.body', value: ['464U-'] },
    ],
  })), null);
  assert.equal(parseSavedSmsReplyTrigger(trigger({
    conditions: [
      { operator: '==', field: 'message.type', value: 2 },
      { operator: 'string-contains-any-of', field: 'message.body', value: [] },
    ],
  })), null);
});

test('real mismatch: saved message.type == 2 matches the exact TYPE_CUSTOM_SMS 20 event', () => {
  const result = savedSmsTriggerMatches(trigger(), event(), scope);
  assert.deepEqual(result, {
    match: true, reason: 'matched', messageTypeId: 20, savedChannelValue: 2, bodyToken: '464U-',
  });
});

test('standard SMS (2) and the numeric message-record type 20 both match the same saved SMS channel', () => {
  const standard = savedSmsTriggerMatches(trigger(), event({
    messageType: 'SMS', messageTypeId: 2, messageTypeString: 'TYPE_SMS',
  }), scope);
  assert.equal(standard.match, true);
  assert.equal(standard.match && standard.messageTypeId, 2);

  const recordShape = savedSmsTriggerMatches(trigger(), event({
    messageType: 'TYPE_CUSTOM_SMS', messageTypeId: undefined, messageTypeString: undefined, type: 20,
  }), scope);
  assert.equal(recordShape.match, true);
  assert.equal(recordShape.match && recordShape.messageTypeId, 20);
});

test('provider neutral: no provider id is required and any provider id is accepted', () => {
  assert.equal(savedSmsTriggerMatches(trigger(), event(), scope).match, true);
  assert.equal(savedSmsTriggerMatches(trigger(), event({ conversationProviderId: 'fixture-other-provider' }), scope).match, true);
});

test('unknown, non-SMS or conflicting message types are rejected rather than mapped to channel 2', () => {
  for (const bad of [
    event({ messageType: 'TYPE_EMAIL', messageTypeId: undefined, messageTypeString: undefined }),
    event({ messageTypeId: 3 }),
    event({ messageType: 'TYPE_CUSTOM_SMS', messageTypeId: 2 }),
    event({ messageType: 'TYPE_CUSTOM_SMS', messageTypeId: undefined, messageTypeString: undefined, type: 2 }),
    event({ messageType: undefined, messageTypeId: undefined, messageTypeString: undefined }),
  ]) {
    assert.deepEqual(savedSmsTriggerMatches(trigger(), bad, scope), { match: false, reason: 'not-sms-channel' });
  }
});

test('receiving-line restriction: a label or a different E.164 line does not match', () => {
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ to: 'BlackCEO LLC' }), scope),
    { match: false, reason: 'receiving-line-not-designated' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ to: '+12025550199' }), scope),
    { match: false, reason: 'receiving-line-not-designated' });
});

test('test-contact restriction: only approved pilot contact ids match', () => {
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ contactId: 'fixture-contact-b' }), scope),
    { match: false, reason: 'test-contact-outside-scope' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ contactId: undefined }), scope),
    { match: false, reason: 'test-contact-outside-scope' });
});

test('direction, location, body and scope are enforced (fail closed)', () => {
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ direction: 'outbound' }), scope),
    { match: false, reason: 'not-inbound' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ locationId: 'fixture-other-location' }), scope),
    { match: false, reason: 'wrong-location' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ body: 'hello there' }), scope),
    { match: false, reason: 'body-not-matched' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event({ body: undefined }), scope),
    { match: false, reason: 'body-not-matched' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event(), { receivingNumber: 'not-a-number', pilotContactIds: [CONTACT] }),
    { match: false, reason: 'missing-scope' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event(), { receivingNumber: LINE, pilotContactIds: [] }),
    { match: false, reason: 'missing-scope' });
  assert.deepEqual(savedSmsTriggerMatches(trigger(), event(), null), { match: false, reason: 'missing-scope' });
});

test('a trigger outside the reviewed saved shape is unsupported, never partially matched', () => {
  assert.deepEqual(savedSmsTriggerMatches({ name: 'Customer Replied', type: 'customer_reply', conditions: [] }, event(), scope),
    { match: false, reason: 'unsupported-trigger' });
  assert.deepEqual(savedSmsTriggerMatches(null, event(), scope), { match: false, reason: 'unsupported-trigger' });
});
