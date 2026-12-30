/**
 * Signed GoHighLevel InboundMessage -> exact CRM message/conversation join.
 *
 * Missing CC-side adapter: events.incoming() accepts already-normalized fields
 * from a trusted service. This module closes the provider-side gap without
 * touching provider settings: verify the original Ed25519 webhook signature
 * (raw bytes, exact kid/key), then require an independently fetched message
 * record, an independently fetched conversation record, and — for an opaque
 * recipient label — an independently supplied per-message
 * inbound-sms-destination receipt.
 *
 * This is a message join only. It does not approve permission, ownership,
 * suppression, a claim, a reply, or a send. Callers still pass the joined
 * message to the existing events.incoming() gate.
 *
 * Reference shape: Skill 87 crm/inbound.py:highlevel_sms/confirm_delivery and
 * source_reader.py:message_read. No approximate matching and no settings.
 */
import {createHash, createPublicKey, verify as verifySignature} from 'node:crypto'
import {heldKind} from './optout.mjs'

export class InboundJoinBlocked extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(reason)
    this.name = 'InboundJoinBlocked'
    this.reason = reason
  }
}

export interface InboundVerificationKey {
  kid: string
  algorithm: string
  publicKey: string
  active: boolean
  expiresAt: number
}

export interface ParsedInboundMessage {
  type: 'InboundMessage'
  direction: 'inbound'
  locationId: string
  messageId: string
  conversationId: string
  contactId: string
  dateAdded: string
  from: string
  to: string
  body: string
  messageType?: string
  messageTypeId?: number
  messageTypeString?: string
  conversationProviderId?: string
  status?: string
  [key: string]: unknown
}

export interface ExactObservation<T> {
  evidenceRef: string
  observedAtMs: number
  record: T
}

export interface CrmMessageRecord {
  id: string
  locationId: string
  contactId: string
  conversationId: string
  direction: string
  from: string
  to: string
  body: string
  dateAdded: string
  messageType?: string
  messageTypeId?: number
  messageTypeString?: string
  conversationProviderId?: string
  status?: string
  [key: string]: unknown
}

export interface CrmConversationRecord {
  id: string
  locationId: string
  contactId: string
  [key: string]: unknown
}

export interface InboundDeliveryReceipt {
  /** 'inbound-app-account': a texting app in this account; names no receiving line, so it has no `to`. */
  kind: 'inbound-sms-destination' | 'inbound-app-account'
  channel: 'SMS'
  direction: 'inbound'
  evidenceRef: string
  observedAtMs: number
  dateAdded: string
  locationId: string
  messageId: string
  conversationId: string
  contactId: string
  conversationProviderId: string
  from: string
  recipientLabel: string
  to?: string
}

export interface InboundRoute {
  locationId: string
  campaignId: string
  revision: number
  number: string
  pilot: boolean
  messageRead: 'message' | 'conversation' | 'managed'
}

export interface VerifySignedInboundInput {
  rawBody: Uint8Array | string
  signature: string
  kid: string
  key: InboundVerificationKey
  nowMs?: number
}

export interface JoinSignedInboundInput extends VerifySignedInboundInput {
  route: InboundRoute
  message: ExactObservation<CrmMessageRecord>
  conversation: ExactObservation<CrmConversationRecord>
  delivery?: InboundDeliveryReceipt | null
  /** The CRM opt-out readback, which the message itself may not show. */
  optOut?: boolean
}

export interface JoinedInboundEvent {
  provider: 'ghl'
  locationId: string
  contactId: string
  conversationId: string
  messageId: string
  to: string
  from: string
  body: string
  direction: 'inbound'
  channel: 'SMS'
  atMs: number
  campaignId: string
  revision: number
  pilot: boolean
  status?: string
  conversationProviderId?: string
}

export interface JoinedInbound {
  decision: 'joined'
  event: JoinedInboundEvent
  evidence: {
    webhookEvidenceRef: string
    messageEvidenceRef: string
    conversationEvidenceRef: string
    deliveryEvidenceRef?: string
  }
  messageRecord: CrmMessageRecord
  conversationRecord: CrmConversationRecord
}

export type InboundJoinResult =
  | JoinedInbound
  | {decision: 'ignore'; reason: string}

const E164 = /^\+[1-9][0-9]{7,14}$/
const KID = /^[A-Za-z0-9_-]{1,128}$/
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const SMS_LABELS = new Set(['SMS', 'TYPE_SMS', 'CUSTOM_SMS', 'TYPE_CUSTOM_SMS'])
const LIVE_WINDOW_PAST = 120_000
const LIVE_WINDOW_FUTURE = 5_000
const OBSERVATION_PAST = 120_000
const MAX_BODY = 65_536
/** A stop is recorded however late it arrives; every other text keeps the age limits above. */
export const STOP = /^\s*(stopall|stop|unsubscribe|cancel|end|quit)\b/i

function blocked(reason: string): never {
  throw new InboundJoinBlocked(reason)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value !== value.trim() ||
      !value.isWellFormed?.() || value.length > 255 || [...value].some(c => c.charCodeAt(0) < 32)) {
    blocked('invalid-' + label)
  }
  return value
}

/** True only for an opaque human label, never a phone-like value. */
export function isLabeledRecipient(value: unknown): boolean {
  return typeof value === 'string' && value === value.trim() && value.length > 0 &&
    value.length < 256 && ![...value].some(c => c.charCodeAt(0) < 32) &&
    /\p{L}/u.test(value) && !/[0-9+]/.test(value)
}

/** HighLevel's signed app copy sends an empty object for a party it does not name. */
function emptyObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0
}

/**
 * Return the independently matched subtype (2 normal / 20 custom) rather than
 * trusting a generic webhook's channel name. A mixture of contradictory subtype
 * fields is a conflict, never a guess.
 */
export function inboundSmsKind(record: Record<string, unknown>, webhook: boolean): 2 | 20 | 'SMS' | null {
  const label = record.messageType
  // "Custom" is a signed copy's label only; the CRM records must still say kind 20 themselves.
  if (typeof label !== 'string' || (!SMS_LABELS.has(label) && !(webhook && label === 'Custom'))) return null
  const fixed: Record<string, 2 | 20> = {TYPE_SMS: 2, CUSTOM_SMS: 20, TYPE_CUSTOM_SMS: 20, Custom: 20}
  let subtype: 2 | 20 | undefined = fixed[label]
  if ('messageTypeString' in record) {
    const name = record.messageTypeString
    if (name !== 'TYPE_SMS' && name !== 'TYPE_CUSTOM_SMS') blocked('conflicting-sms-channel-types')
    const code = name === 'TYPE_SMS' ? 2 : 20
    if (subtype !== undefined && subtype !== code) blocked('conflicting-sms-channel-types')
    subtype = code
  }
  const numericKeys = webhook ? ['messageTypeId'] : ['messageTypeId', 'type']
  for (const key of numericKeys) {
    if (!(key in record)) continue
    const code = record[key]
    if (typeIsNotNumber(code) || (code !== 2 && code !== 20) || (subtype !== undefined && subtype !== code)) {
      blocked('conflicting-sms-channel-types')
    }
    subtype = code
  }
  if (subtype === 20) {
    const provider = record.conversationProviderId
    if (typeof provider !== 'string' || !provider.trim()) blocked('custom-sms-provider-missing')
  }
  return subtype ?? (webhook ? 'SMS' : 2)
}

function typeIsNotNumber(value: unknown): boolean {
  return typeof value !== 'number' || !Number.isInteger(value)
}

function timestampMs(value: unknown, label: string): number {
  if (typeof value !== 'string' || !ISO_WITH_ZONE.test(value)) blocked('invalid-' + label)
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) blocked('invalid-' + label)
  return ms
}

function fresh<T>(observation: ExactObservation<T> | undefined | null, label: string, nowMs: number, at: number,
                  maxAge = OBSERVATION_PAST): ExactObservation<T> {
  if (!observation || typeof observation.evidenceRef !== 'string' || !observation.evidenceRef.trim()) {
    blocked('missing-' + label + '-evidence')
  }
  if (typeof observation.observedAtMs !== 'number' || !Number.isInteger(observation.observedAtMs)) {
    blocked('invalid-' + label + '-observation-time')
  }
  if (observation.observedAtMs < nowMs - maxAge || observation.observedAtMs > nowMs + LIVE_WINDOW_FUTURE ||
      observation.observedAtMs < at - LIVE_WINDOW_FUTURE) blocked('stale-' + label + '-observation')
  if (!observation.record || typeof observation.record !== 'object') blocked('missing-' + label + '-record')
  return observation
}

function rawBytes(rawBody: Uint8Array | string): Uint8Array {
  const raw = typeof rawBody === 'string' ? new TextEncoder().encode(rawBody) : rawBody
  if (!(raw instanceof Uint8Array) || raw.length < 1 || raw.length > MAX_BODY) blocked('invalid-webhook-body')
  return raw
}

/**
 * Verify the original HighLevel webhook Ed25519 signature over the exact raw
 * bytes with the exact kid's active key, then validate the InboundMessage.
 * Any ambiguity or malformed proof throws InboundJoinBlocked (fail closed).
 */
export function verifySignedInboundMessage(input: VerifySignedInboundInput): {message: ParsedInboundMessage; evidenceRef: string} {
  const nowMs = input.nowMs ?? Date.now()
  const raw = rawBytes(input.rawBody)
  if (typeof input.kid !== 'string' || !KID.test(input.kid)) blocked('invalid-signature-kid')
  if (typeof input.signature !== 'string' || !input.signature || input.signature.length > 1024) blocked('invalid-signature')
  const key = input.key
  if (!key || key.kid !== input.kid || key.algorithm !== 'Ed25519' || key.active !== true) {
    blocked('verification-key-unavailable')
  }
  if (typeof key.expiresAt !== 'number' || key.expiresAt * 1000 <= nowMs) blocked('verification-key-expired')
  try {
    const publicKey = createPublicKey({key: key.publicKey, format: 'pem'})
    if (publicKey.asymmetricKeyType !== 'ed25519') blocked('verification-key-wrong-type')
    const sig = Buffer.from(input.signature, 'base64')
    if (sig.length !== 64 || !verifySignature(null, raw, publicKey, sig)) blocked('webhook-signature-invalid')
  } catch (error) {
    if (error instanceof InboundJoinBlocked) throw error
    blocked('webhook-signature-invalid')
  }
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder().decode(raw)) } catch { blocked('invalid-webhook-json') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) blocked('invalid-webhook-object')
  const o = parsed as Record<string, unknown>
  if (o.type !== 'InboundMessage' || o.direction !== 'inbound') blocked('not-inbound-message')
  const message = o as ParsedInboundMessage
  text(message.locationId, 'location')
  text(message.messageId, 'message')
  text(message.conversationId, 'conversation')
  text(message.contactId, 'contact')
  if (typeof message.body !== 'string' || message.body.length >= 16_000) blocked('invalid-message-body')
  // A texting app's copy ("Custom", subtype 20) may name neither party; HighLevel sends {} for both.
  // '' until withRecordParties fills it. An empty object counts as not given for subtype 20 only.
  const kind = inboundSmsKind(o, true)
  if (kind === null) blocked('not-inbound-sms')
  if (kind === 20) {
    if (message.from === undefined || message.from === null || emptyObject(message.from)) message.from = ''
    if (message.to === undefined || message.to === null || emptyObject(message.to)) message.to = ''
  }
  if (!(kind === 20 && message.from === '') && (typeof message.from !== 'string' || !E164.test(message.from))) blocked('invalid-sender')
  if (!(kind === 20 && message.to === '') && (typeof message.to !== 'string' || !message.to)) blocked('invalid-recipient')
  timestampMs(message.dateAdded, 'message-time')
  return {message, evidenceRef: 'ghl:' + input.kid + ':' + createHash('sha256').update(raw).digest('hex')}
}

/**
 * Validate the independently fetched exact message record and exact
 * conversation record against the signed original.
 */
export function exactJoin(original: ParsedInboundMessage, message: ExactObservation<CrmMessageRecord>,
                          conversation: ExactObservation<CrmConversationRecord>): void {

  const at = timestampMs(original.dateAdded, 'message-time')
  const rec = message.record
  if (!rec || typeof rec !== 'object') blocked('missing-message-record')
  if (rec.id !== original.messageId || rec.locationId !== original.locationId ||
      rec.contactId !== original.contactId || rec.conversationId !== original.conversationId) {
    blocked('message-identity-mismatch')
  }
  if (rec.direction !== 'inbound' || rec.from !== original.from || rec.body !== original.body) blocked('message-content-mismatch')
  if (Math.abs(timestampMs(rec.dateAdded, 'message-time') - at) > 1000) blocked('message-time-mismatch')
  if (typeof rec.to !== 'string' || !rec.to) blocked('invalid-message-recipient')
  if (original.conversationProviderId !== rec.conversationProviderId) blocked('message-provider-mismatch')
  if (inboundSmsKind(rec, false) === null) blocked('message-not-sms')
  const webhookKind = inboundSmsKind(original, true)
  const recordKind = inboundSmsKind(rec, false)
  if (webhookKind !== 'SMS' && webhookKind !== recordKind) blocked('message-subtype-mismatch')

  const conv = conversation.record
  if (!conv || typeof conv !== 'object') blocked('missing-conversation-record')
  if (conv.id !== original.conversationId || conv.locationId !== original.locationId ||
      conv.contactId !== original.contactId) blocked('conversation-join-mismatch')
  if (message.evidenceRef === conversation.evidenceRef) blocked('message-conversation-evidence-must-be-separate')
}

/**
 * Resolve the signed recipient to the configured line. A numeric recipient only
 * matches exactly. An opaque label needs route.messageRead === managed, a
 * custom-SMS subtype, and the independent per-message line receipt.
 */
export function resolveInboundDestination(original: ParsedInboundMessage, message: ExactObservation<CrmMessageRecord>,
                                           route: InboundRoute, delivery: InboundDeliveryReceipt | null | undefined,
                                           nowMs: number, maxAge = OBSERVATION_PAST): string | null {
  if (!route || typeof route.number !== 'string' || !E164.test(route.number)) blocked('invalid-route-number')
  const target = route.number
  const record = message.record
  const parties = [original.to, record.to]
  if (parties[0] === target && parties[1] === target) return target
  // A different literal E.164 line is not a label and cannot be approximated.
  if (parties[0] !== target && E164.test(parties[0])) return null
  if (route.messageRead !== 'managed') blocked('opaque-recipient-requires-managed-route')
  if (inboundSmsKind(record, false) !== 20 ||
      !(inboundSmsKind(original, true) === 20 || inboundSmsKind(original, true) === 'SMS')) blocked('opaque-recipient-requires-custom-sms')
  const labels = [...new Set(parties.filter(v => v !== target))]
  if (labels.length !== 1 || !isLabeledRecipient(labels[0])) blocked('opaque-recipient-label-mismatch')
  const at = timestampMs(original.dateAdded, 'message-time')
  if (!delivery) blocked('inbound-label-line-receipt-missing')
  fresh({evidenceRef: delivery.evidenceRef, observedAtMs: delivery.observedAtMs, record: delivery as unknown as object},
        'delivery', nowMs, at, maxAge)
  const app = delivery.kind === 'inbound-app-account'
  if ((!app && delivery.kind !== 'inbound-sms-destination') || delivery.channel !== 'SMS' || delivery.direction !== 'inbound') {
    blocked('inbound-label-line-receipt-invalid')
  }
  // The app record claims no line: exactly 13 keys and no `to`. The signed copy names the account and the
  // posted record carries the route's number, as confirm_delivery rewrites it.
  if (app && ('to' in delivery || Object.keys(delivery).length !== 13 || parties[1] !== target)) blocked('inbound-app-account-receipt-mismatch')
  if ((!app && delivery.to !== target) || delivery.recipientLabel !== labels[0]) blocked('inbound-label-line-receipt-mismatch')
  if (delivery.evidenceRef === message.evidenceRef) blocked('delivery-receipt-must-be-separate')
  if (Math.abs(timestampMs(delivery.dateAdded, 'delivery-date') - at) > 1000) blocked('delivery-date-mismatch')
  for (const key of ['locationId', 'messageId', 'conversationId', 'contactId', 'from', 'conversationProviderId'] as const) {
    if (delivery[key] !== original[key]) blocked('delivery-identity-mismatch')
  }
  return target
}

/**
 * HighLevel signs a texting app's text with no `to` and no `from` — sometimes `{}` for both. Only an
 * app-account receipt may stand in: it gives the name, the message record gives the sender.
 */
function withRecordParties(signed: ParsedInboundMessage, message: ExactObservation<CrmMessageRecord>,
                           delivery: InboundDeliveryReceipt | null | undefined): ParsedInboundMessage {
  const fromGiven = Boolean(signed.from) && !emptyObject(signed.from)
  const toGiven = Boolean(signed.to) && !emptyObject(signed.to)
  if (fromGiven && toGiven) return signed
  if (delivery?.kind !== 'inbound-app-account') blocked('app-copy-needs-app-account-receipt')
  const from = fromGiven ? signed.from : message.record.from
  if (typeof from !== 'string' || !E164.test(from)) blocked('invalid-sender')
  const to = toGiven ? signed.to : delivery.recipientLabel
  if (!toGiven && !isLabeledRecipient(to)) blocked('opaque-recipient-label-mismatch')
  return {...signed, from, to}
}

/**
 * Full signed InboundMessage -> exact CRM join. Returns the message fact for
 * the existing events.incoming() gate (after the caller adds independent
 * permission/ownership facts); does not claim or send.
 */
export function joinSignedInboundMessage(input: JoinSignedInboundInput): InboundJoinResult {
  const nowMs = input.nowMs ?? Date.now()
  const {message: signed, evidenceRef: webhookEvidenceRef} = verifySignedInboundMessage(input)
  const at = timestampMs(signed.dateAdded, 'message-time')
  // The record is read before exactJoin proves it is this message; it can only lift an age limit.
  const stop = input.optOut === true || STOP.test(signed.body) || heldKind(signed.body) === 'stop' || signed.status === 'opt_out' ||
    // "CODE stop": this only lifts the age limit, and incoming() judges it again with the campaign's own code.
    (signed.body.match(/[a-z0-9]{4}(?=-[abcdu]-)/gi) ?? []).some((code) => heldKind(signed.body, code.toUpperCase()) === 'stop') ||
    input.message?.record?.status === 'opt_out'
  if ((!stop && at < nowMs - LIVE_WINDOW_PAST) || at > nowMs + LIVE_WINDOW_FUTURE) blocked('inbound-message-outside-live-window')
  const maxAge = stop ? Infinity : OBSERVATION_PAST
  if (typeof input.route?.locationId !== 'string' || input.route.locationId !== signed.locationId ||
      typeof input.route.campaignId !== 'string' || !input.route.campaignId ||
      !Number.isSafeInteger(input.route.revision) || input.route.revision < 1 ||
      typeof input.route.pilot !== 'boolean') blocked('invalid-route-scope')
  const message = fresh(input.message, 'message', nowMs, at, maxAge)
  const conversation = fresh(input.conversation, 'conversation', nowMs, at, maxAge)
  if (input.delivery && input.delivery.evidenceRef === conversation.evidenceRef) blocked('delivery-receipt-must-be-separate')
  const original = withRecordParties(signed, message, input.delivery)
  exactJoin(original, message, conversation)
  const target = resolveInboundDestination(original, message, input.route, input.delivery, nowMs, maxAge)
  if (target === null) return {decision: 'ignore', reason: 'different-receiving-line'}
  const record = message.record
  return {
    decision: 'joined',
    event: {
      provider: 'ghl',
      locationId: original.locationId,
      contactId: original.contactId,
      conversationId: original.conversationId,
      messageId: original.messageId,
      to: target,
      from: original.from,
      body: original.body,
      direction: 'inbound',
      channel: 'SMS',
      atMs: at,
      campaignId: input.route.campaignId,
      revision: input.route.revision,
      pilot: input.route.pilot,
      // A signed callback opt-out must survive even when the readback status differs;
      // either side reporting opt_out suppresses this inbound.
      ...((original.status === 'opt_out' || record.status === 'opt_out') ? {status: 'opt_out'}
        : (typeof record.status === 'string' ? {status: record.status} : {})),
      ...(typeof record.conversationProviderId === 'string' ? {conversationProviderId: record.conversationProviderId} : {}),
    },
    evidence: {
      webhookEvidenceRef,
      messageEvidenceRef: message.evidenceRef,
      conversationEvidenceRef: conversation.evidenceRef,
      ...(input.delivery ? {deliveryEvidenceRef: input.delivery.evidenceRef} : {}),
    },
    messageRecord: record,
    conversationRecord: conversation.record,
  }
}

/** Caller-supplied authenticated CRM read (returns parsed JSON; no provider settings). */
export type GhlRead = (path: string) => Promise<unknown>

export interface InboundJoinLookup {
  locationId: string
  contactId: string
  conversationId: string
  messageId: string
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function digestRecord(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** GET /conversations/messages/{messageId} or the exact conversation message list. */
export async function fetchExactCrmMessage(read: GhlRead, lookup: InboundJoinLookup,
                                          mode: 'message' | 'conversation', nowMs = Date.now()): Promise<ExactObservation<CrmMessageRecord>> {
  text(lookup.messageId, 'lookup-message')
  text(lookup.conversationId, 'lookup-conversation')
  text(lookup.contactId, 'lookup-contact')
  text(lookup.locationId, 'lookup-location')
  let record: unknown
  if (mode === 'message') {
    const answer = await read('/conversations/messages/' + encodeURIComponent(lookup.messageId))
    const wrapper = objectValue(answer)
    record = wrapper && wrapper.message !== undefined ? wrapper.message : answer
  } else if (mode === 'conversation') {
    const answer = await read('/conversations/' + encodeURIComponent(lookup.conversationId) + '/messages')
    const wrapper = objectValue(answer)
    let rows: unknown = wrapper?.messages
    const nested = objectValue(rows)
    if (nested) rows = nested.messages
    if (!Array.isArray(rows)) blocked('exact-conversation-message-list-missing')
    const matches = rows.filter(row => objectValue(row)?.id === lookup.messageId)
    if (matches.length !== 1) blocked('exact-conversation-message-not-unique')
    record = matches[0]
  } else {
    blocked('unsupported-message-read-mode')
  }
  const exact = objectValue(record)
  if (!exact) blocked('exact-message-read-missing')
  if (exact.id !== lookup.messageId || exact.locationId !== lookup.locationId ||
      exact.contactId !== lookup.contactId || exact.conversationId !== lookup.conversationId) blocked('exact-message-read-mismatch')
  return {evidenceRef: 'ghl:message:' + digestRecord(exact), observedAtMs: nowMs, record: exact as CrmMessageRecord}
}

/** GET /conversations/{conversationId} and bind it to the same exact scope. */
export async function fetchExactCrmConversation(read: GhlRead, lookup: InboundJoinLookup,
                                                 nowMs = Date.now()): Promise<ExactObservation<CrmConversationRecord>> {
  text(lookup.conversationId, 'lookup-conversation')
  const answer = await read('/conversations/' + encodeURIComponent(lookup.conversationId))
  const wrapper = objectValue(answer)
  const exact = objectValue(wrapper?.conversation) ?? wrapper
  if (!exact) blocked('exact-conversation-read-missing')
  if (exact.id !== lookup.conversationId || exact.locationId !== lookup.locationId ||
      exact.contactId !== lookup.contactId) blocked('exact-conversation-read-mismatch')
  if (exact.deleted === true) blocked('conversation-deleted')
  return {evidenceRef: 'ghl:conversation:' + digestRecord(exact), observedAtMs: nowMs, record: exact as CrmConversationRecord}
}

/**
 * Convenience: verify the signed raw webhook then fetch the exact message and
 * conversation with the caller's authorized read. No provider settings read.
 */
export async function joinSignedInboundFromCrm(input: Omit<JoinSignedInboundInput, 'message' | 'conversation'> & {
  read: GhlRead
  nowMs?: number
}): Promise<InboundJoinResult> {
  const nowMs = input.nowMs ?? Date.now()
  const {message: original} = verifySignedInboundMessage({...input, nowMs})
  const lookup: InboundJoinLookup = {
    locationId: original.locationId, contactId: original.contactId,
    conversationId: original.conversationId, messageId: original.messageId,
  }
  const mode = input.route?.messageRead
  if (mode !== 'message' && mode !== 'conversation') blocked('managed-route-requires-independent-snapshot')
  const message = await fetchExactCrmMessage(input.read, lookup, mode, nowMs)
  const conversation = await fetchExactCrmConversation(input.read, lookup, nowMs)
  return joinSignedInboundMessage({...input, message, conversation, nowMs})
}
