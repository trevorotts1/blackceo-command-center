/**
 * SMS reply-channel adapter for the saved HighLevel Customer Replied trigger.
 *
 * The saved Customer Replied trigger stores its Reply channel filter as
 * message.type == 2 (the builder option labelled "SMS"). HighLevel returns a
 * custom-provider SMS as messageType "TYPE_CUSTOM_SMS" with numeric message
 * type 20. Comparing 2 with 20 literally drops every custom SMS before the
 * guard or the Priority Code flow can run.
 *
 * This module is the supported adapter between the two published shapes:
 *
 *   saved workflow trigger:  {field:"message.type", operator:"==", value:2}
 *   exact signed event:      messageType/messageTypeString/messageTypeId (or
 *                            the numeric "type" on a HighLevel message record)
 *
 * Both documented SMS spellings - standard SMS (2) and custom-provider SMS
 * (20) - belong to the same Reply channel "SMS". No other channel is mapped
 * to SMS, and unknown or conflicting type fields never match.
 *
 * The match function also enforces the receiving-line and approved-test-contact
 * restrictions of the pilot: event.to must be the designated E.164 line, not a
 * label; event.contactId must be one of the approved pilot contact ids. The
 * adapter is provider neutral - no provider id is required or compared - and
 * it never sends, fetches or writes anything.
 */

export type JsonRecord = Record<string, unknown>;

export const SMS_REPLY_CHANNEL = 2 as const;
export const SMS_MESSAGE_TYPE_IDS = [2, 20] as const;
export type SmsMessageTypeId = (typeof SMS_MESSAGE_TYPE_IDS)[number];

/** HighLevel messageType spellings accepted for SMS by crm.inbound.sms_kind. */
const SMS_MESSAGE_TYPE_NAMES: Readonly<Record<string, SmsMessageTypeId>> = Object.freeze({
  SMS: 2,
  TYPE_SMS: 2,
  CUSTOM_SMS: 20,
  TYPE_CUSTOM_SMS: 20,
});

const E164 = /^\+[1-9]\d{7,14}$/;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type SavedSmsTrigger = {
  type: 'customer_reply';
  name: 'Customer Replied';
  conditions: [JsonRecord, JsonRecord];
  [key: string]: unknown;
};

export type ParsedSmsReplyTrigger = {
  channel: 'SMS';
  savedChannelValue: typeof SMS_REPLY_CHANNEL;
  bodyContainsAnyOf: string[];
};

export type SmsReplyTriggerScope = {
  /** Designated receiving line as E.164; a label can never satisfy this. */
  receivingNumber: string;
  /** Approved pilot contact ids only (never a wildcard). */
  pilotContactIds: readonly string[];
  /** When supplied, event.locationId must be exactly this location. */
  locationId?: string;
};

export type SmsReplyTriggerFailure =
  | 'unsupported-trigger'
  | 'missing-scope'
  | 'not-inbound'
  | 'wrong-location'
  | 'test-contact-outside-scope'
  | 'receiving-line-not-designated'
  | 'not-sms-channel'
  | 'body-not-matched';

export type SmsReplyTriggerResult =
  | { match: true; reason: 'matched'; messageTypeId: SmsMessageTypeId;
      savedChannelValue: typeof SMS_REPLY_CHANNEL; bodyToken: string }
  | { match: false; reason: SmsReplyTriggerFailure };

function fail(reason: SmsReplyTriggerFailure): SmsReplyTriggerResult {
  return { match: false, reason };
}

/**
 * Resolve the numeric SMS type of an exact HighLevel InboundMessage event (or
 * HighLevel message record).
 *
 * Supported ids: 2 = standard SMS (TYPE_SMS), 20 = custom-provider SMS
 * (TYPE_CUSTOM_SMS). Returns null when the event is not SMS, when any present
 * type field is unknown, or when the type fields disagree. The webhook event's
 * string "type" ("InboundMessage") is ignored because it is an event type, not
 * a message type.
 */
export function smsMessageTypeId(event: unknown): SmsMessageTypeId | null {
  if (!isRecord(event)) return null;
  const seen = new Set<SmsMessageTypeId>();
  for (const key of ['messageType', 'messageTypeString'] as const) {
    const value = event[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return null;
    const id = SMS_MESSAGE_TYPE_NAMES[value];
    if (id === undefined) return null;
    seen.add(id);
  }
  for (const key of ['messageTypeId', 'type'] as const) {
    const value = event[key];
    if (value === undefined || value === null) continue;
    if (key === 'type' && typeof value === 'string') continue;
    if (typeof value !== 'number' || !Number.isInteger(value)) return null;
    if (value !== 2 && value !== 20) return null;
    seen.add(value as SmsMessageTypeId);
  }
  if (seen.size !== 1) return null;
  return [...seen][0];
}

/**
 * Parse only the saved Customer Replied shape accepted by the reviewed draft
 * gate: exactly the Reply channel filter (message.type == 2, "SMS") and one
 * string-contains-any-of Message body filter. Any extra, missing, reordered
 * with another field, or widened condition returns null (fail closed).
 */
export function parseSavedSmsReplyTrigger(trigger: unknown): ParsedSmsReplyTrigger | null {
  if (!isRecord(trigger)) return null;
  if (trigger.type !== 'customer_reply' || trigger.name !== 'Customer Replied') return null;
  if (!Array.isArray(trigger.conditions) || trigger.conditions.length !== 2) return null;
  let channel: JsonRecord | undefined;
  let body: JsonRecord | undefined;
  for (const condition of trigger.conditions) {
    if (!isRecord(condition)) return null;
    if (condition.field === 'message.type') {
      if (channel) return null;
      channel = condition;
    } else if (condition.field === 'message.body') {
      if (body) return null;
      body = condition;
    } else {
      return null;
    }
  }
  if (!channel || !body) return null;
  if (channel.operator !== '==' || channel.value !== SMS_REPLY_CHANNEL) return null;
  if (body.operator !== 'string-contains-any-of' || !Array.isArray(body.value) || body.value.length === 0) return null;
  if (!body.value.every((value): value is string => typeof value === 'string' && value.length > 0)) return null;
  return { channel: 'SMS', savedChannelValue: SMS_REPLY_CHANNEL, bodyContainsAnyOf: [...body.value] };
}

/**
 * Evaluate the saved Customer Replied SMS trigger against one exact signed
 * InboundMessage event, preserving the pilot receiving-line and test-contact
 * restrictions.
 *
 * A match requires, in order:
 *   - the saved trigger is exactly the reviewed customer_reply shape;
 *   - event.direction is "inbound" and the optional location matches;
 *   - event.contactId is an approved pilot contact id;
 *   - event.to is the designated receiving E.164 number (never a label);
 *   - messageType/messageTypeString/messageTypeId fields resolve to SMS (2 or 20) without
 *     conflict: the saved reply channel 2 applies to both SMS spellings;
 *   - event.body contains one of the saved body tokens.
 */
export function savedSmsTriggerMatches(
  trigger: unknown,
  event: unknown,
  scope: unknown,
): SmsReplyTriggerResult {
  const parsed = parseSavedSmsReplyTrigger(trigger);
  if (!parsed) return fail('unsupported-trigger');
  if (!isRecord(event) || !isRecord(scope)) return fail('missing-scope');
  if (typeof scope.receivingNumber !== 'string' || !E164.test(scope.receivingNumber)) return fail('missing-scope');
  if (!Array.isArray(scope.pilotContactIds) || scope.pilotContactIds.length === 0
      || !scope.pilotContactIds.every((id) => typeof id === 'string' && id.length > 0)) return fail('missing-scope');
  if (scope.locationId !== undefined && event.locationId !== scope.locationId) return fail('wrong-location');
  if (event.direction !== 'inbound') return fail('not-inbound');
  if (typeof event.contactId !== 'string' || !scope.pilotContactIds.includes(event.contactId)) {
    return fail('test-contact-outside-scope');
  }
  if (event.to !== scope.receivingNumber) return fail('receiving-line-not-designated');
  const messageTypeId = smsMessageTypeId(event);
  if (messageTypeId === null) return fail('not-sms-channel');
  const body = typeof event.body === 'string' ? event.body : '';
  const bodyToken = parsed.bodyContainsAnyOf.find((token) => body.includes(token));
  if (bodyToken === undefined) return fail('body-not-matched');
  return { match: true, reason: 'matched', messageTypeId, savedChannelValue: parsed.savedChannelValue, bodyToken };
}