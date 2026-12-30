import './_isolated-db'
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash, generateKeyPairSync, sign as cryptoSign} from 'node:crypto'
import Database from 'better-sqlite3'
import {
  InboundJoinBlocked,
  inboundSmsKind,
  isLabeledRecipient,
  joinSignedInboundMessage,
  fetchExactCrmMessage,
  fetchExactCrmConversation,
  joinSignedInboundFromCrm,
  verifySignedInboundMessage,
  type InboundDeliveryReceipt,
  type InboundVerificationKey,
} from '../../src/lib/ad-to-text/inbound-join'
import {mergeInboundAuthority, resolveSignedInboundRoute} from '../../src/lib/ad-to-text/signed-inbound'
import {requirePilotContact} from '../../src/lib/ad-to-text/events'
import {reportRoutes} from '../../src/lib/ad-to-text/receiver'
import {Issue, digest, setup, type Profile} from '../../src/lib/ad-to-text/store'

const NOW = Date.UTC(2026, 11, 26, 19, 0, 0)
const AT = NOW - 1000
const LOC = 'location-1'
const CONTACT = 'contact-1'
const CONV = 'conversation-1'
const MSG = 'message-1'
const FROM = '+12025550101'
const TO = '+12026174181'
const LABEL = 'Ad to Text'
const PROVIDER = 'provider-1'

function keys(): {key: InboundVerificationKey; privateKey: any} {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519')
  return {
    key: {kid: 'kid-1', algorithm: 'Ed25519', publicKey: publicKey.export({type: 'spki', format: 'pem'}).toString(), active: true, expiresAt: Math.floor(NOW / 1000) + 3600},
    privateKey,
  }
}

function customMessage(): Record<string, any> {
  return {
    type: 'InboundMessage', direction: 'inbound', locationId: LOC, contactId: CONTACT,
    conversationId: CONV, messageId: MSG, dateAdded: new Date(AT).toISOString(), from: FROM,
    to: TO, body: 'Hello 464U-ABCDE-ABCDEFGHJK', messageType: 'TYPE_CUSTOM_SMS',
    messageTypeId: 20, messageTypeString: 'TYPE_CUSTOM_SMS', conversationProviderId: PROVIDER,
    status: 'delivered',
  }
}

function recordOf(over: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: MSG, locationId: LOC, contactId: CONTACT, conversationId: CONV,
    direction: 'inbound', from: FROM, to: TO, body: customMessage().body,
    dateAdded: new Date(AT).toISOString(), messageType: 'TYPE_CUSTOM_SMS',
    messageTypeId: 20, messageTypeString: 'TYPE_CUSTOM_SMS', conversationProviderId: PROVIDER,
    status: 'delivered', ...over,
  }
}

function conversation(over: Record<string, unknown> = {}): Record<string, any> {
  return {id: CONV, locationId: LOC, contactId: CONTACT, ...over}
}

function signed(event: Record<string, unknown>) {
  const {key, privateKey} = keys()
  const raw = Buffer.from(JSON.stringify(event))
  return {
    rawBody: raw, signature: cryptoSign(null, raw, privateKey).toString('base64'), kid: key.kid, key,
    nowMs: NOW,
    route: {locationId: LOC, campaignId: 'campaign-1', revision: 1, number: TO, pilot: true, messageRead: 'managed'},
    message: {evidenceRef: 'fixture:message:1', observedAtMs: NOW, record: recordOf()},
    conversation: {evidenceRef: 'fixture:conversation:1', observedAtMs: NOW, record: conversation()},
  } as any
}

function delivery(over: Record<string, unknown> = {}): InboundDeliveryReceipt {
  return {
    kind: 'inbound-sms-destination', channel: 'SMS', direction: 'inbound',
    evidenceRef: 'fixture:delivery:1', observedAtMs: NOW,
    dateAdded: new Date(AT).toISOString(), locationId: LOC, messageId: MSG,
    conversationId: CONV, contactId: CONTACT, conversationProviderId: PROVIDER,
    from: FROM, recipientLabel: LABEL, to: TO, ...over,
  }
}

test('valid signed custom InboundMessage + exact message/conversation joins', () => {
  const input = signed(customMessage())
  const out = joinSignedInboundMessage(input)
  assert.equal(out.decision, 'joined')
  if (out.decision !== 'joined') return
  assert.equal(out.event.provider, 'ghl')
  assert.equal(out.event.to, TO)
  assert.equal(out.event.atMs, AT)
  assert.equal(out.event.campaignId, 'campaign-1')
  assert.equal(out.evidence.webhookEvidenceRef, 'ghl:kid-1:' + createHash('sha256').update(input.rawBody).digest('hex'))
  assert.equal(out.evidence.messageEvidenceRef, 'fixture:message:1')
  assert.equal(out.evidence.conversationEvidenceRef, 'fixture:conversation:1')
  assert.equal(out.messageRecord.id, MSG)
})

test('a late "CODE stop" with no opt-out flag is joined, a late code alone is not', () => {
  const late = (body: string) => {
    const input = signed({...customMessage(), body})
    input.message.record = recordOf({body})
    input.nowMs = input.message.observedAtMs = input.conversation.observedAtMs = NOW + 600_000
    return input
  }
  assert.equal(joinSignedInboundMessage(late('464U-A-6QX9T4K2MP stop')).decision, 'joined')
  assert.throws(() => joinSignedInboundMessage(late('464U-A-6QX9T4K2MP')), (e: InboundJoinBlocked) => e.reason === 'inbound-message-outside-live-window')
})

test('valid label resolves only with managed route and exact independent per-message delivery receipt', () => {
  const event = {...customMessage(), to: LABEL}
  const input = signed(event)
  input.message.record = recordOf({to: LABEL})
  input.delivery = delivery()
  const out = joinSignedInboundMessage(input)
  assert.equal(out.decision, 'joined')
  if (out.decision === 'joined') {
    assert.equal(out.event.to, TO)
    assert.equal(out.evidence.deliveryEvidenceRef, 'fixture:delivery:1')
  }
})

test('label without an independent line receipt is blocked, never guessed from the route number', () => {
  const input = signed({...customMessage(), to: LABEL})
  input.message.record = recordOf({to: LABEL})
  assert.throws(() => joinSignedInboundMessage(input), (e: InboundJoinBlocked) => e.reason === 'inbound-label-line-receipt-missing')
})

test('label receipt must be fresh, separate and for this exact message', () => {
  for (const bad of [
    delivery({observedAtMs: NOW - 120_001}),
    delivery({evidenceRef: 'fixture:message:1'}),
    delivery({evidenceRef: 'fixture:conversation:1'}),
    delivery({messageId: 'other-message'}),
    delivery({conversationId: 'other-conversation'}),
    delivery({contactId: 'other-contact'}),
    delivery({from: '+12025550199'}),
    delivery({recipientLabel: 'Other Label'}),
    delivery({to: '+12026174182'}),
    delivery({dateAdded: new Date(AT - 2000).toISOString()}),
  ]) {
    const input = signed({...customMessage(), to: LABEL})
    input.message.record = recordOf({to: LABEL})
    input.delivery = bad
    assert.throws(() => joinSignedInboundMessage(input), (e: InboundJoinBlocked) => e instanceof InboundJoinBlocked, JSON.stringify(bad))
  }
})

test('label with non-managed route is blocked even if a receipt is supplied', () => {
  const input = signed({...customMessage(), to: LABEL})
  input.message.record = recordOf({to: LABEL})
  input.delivery = delivery()
  input.route.messageRead = 'message'
  assert.throws(() => joinSignedInboundMessage(input), (e: InboundJoinBlocked) => e.reason === 'opaque-recipient-requires-managed-route')
})

test('signed message must match the independently fetched message record exactly', () => {
  for (const over of [
    {id: 'other'}, {locationId: 'other-location'}, {contactId: 'other-contact'}, {conversationId: 'other-conversation'},
    {direction: 'outbound'}, {from: '+12025550199'}, {body: 'different text'},
    {dateAdded: new Date(AT - 1001).toISOString()}, {conversationProviderId: 'other-provider'},
  ]) {
    const input = signed(customMessage())
    input.message.record = recordOf(over)
    assert.throws(() => joinSignedInboundMessage(input), (e: InboundJoinBlocked) => e instanceof InboundJoinBlocked, JSON.stringify(over))
  }
})

test('conversation must be the exact conversation for the signed contact and be separate evidence', () => {
  const good = signed(customMessage())
  assert.equal(joinSignedInboundMessage(good).decision, 'joined')
  for (const over of [{id: 'other-conversation'}, {locationId: 'other-location'}, {contactId: 'other-contact'}]) {
    const input = signed(customMessage())
    input.conversation.record = conversation(over)
    assert.throws(() => joinSignedInboundMessage(input), (e: InboundJoinBlocked) => e instanceof InboundJoinBlocked, JSON.stringify(over))
  }
  const same = signed(customMessage())
  same.conversation.evidenceRef = same.message.evidenceRef
  assert.throws(() => joinSignedInboundMessage(same), (e: InboundJoinBlocked) => e.reason === 'message-conversation-evidence-must-be-separate')
})

test('stale or future message/conversation observations are blocked', () => {
  for (const m of [{observedAtMs: NOW - 120_001}, {observedAtMs: NOW + 5_001}, {evidenceRef: ''}]) {
    const input = signed(customMessage())
    input.message = {...input.message, ...m}
    assert.throws(() => joinSignedInboundMessage(input), (e: InboundJoinBlocked) => e instanceof InboundJoinBlocked)
  }
})

test('Ed25519 signature, kid, active flag, expiry and algorithm all fail closed', () => {
  const base = signed(customMessage())
  for (const change of [
    (i: any) => { i.rawBody = Buffer.concat([i.rawBody, Buffer.from(' ')]) },
    (i: any) => { i.signature = 'AAAA' },
    (i: any) => { i.kid = 'kid-2' },
    (i: any) => { i.key.active = false },
    (i: any) => { i.key.expiresAt = Math.floor(NOW / 1000) },
    (i: any) => { i.key.algorithm = 'RSA' },
  ]) {
    const input = structuredClone(base); change(input)
    assert.throws(() => joinSignedInboundMessage(input), (e: InboundJoinBlocked) => e instanceof InboundJoinBlocked)
  }
})

test('numeric recipient mismatch is ignored, not approximated, and old webhook is outside the live window', () => {
  const otherLine = {...customMessage(), to: '+12026174182'}
  const input = signed(otherLine)
  input.message.record = recordOf({to: '+12026174182'})
  assert.deepEqual(joinSignedInboundMessage(input), {decision: 'ignore', reason: 'different-receiving-line'})

  const old = signed({...customMessage(), dateAdded: new Date(NOW - 120_001).toISOString()})
  assert.throws(() => joinSignedInboundMessage(old), (e: InboundJoinBlocked) => e.reason === 'inbound-message-outside-live-window')
})

test('message subtype contradictions and non-InboundMessage events are refused', () => {
  assert.equal(inboundSmsKind(customMessage(), true), 20)
  assert.equal(inboundSmsKind(recordOf(), false), 20)
  assert.equal(inboundSmsKind({messageType: 'TYPE_SMS', messageTypeId: 2}, true), 2)
  assert.throws(() => inboundSmsKind({messageType: 'TYPE_SMS', messageTypeId: 20}, true), (e: InboundJoinBlocked) => e.reason === 'conflicting-sms-channel-types')
  assert.throws(() => joinSignedInboundMessage(signed({...customMessage(), messageTypeId: 2})), (e: InboundJoinBlocked) => e instanceof InboundJoinBlocked)
  assert.throws(() => joinSignedInboundMessage(signed({...customMessage(), direction: 'outbound'})), (e: InboundJoinBlocked) => e.reason === 'not-inbound-message')
})

test('labeled recipient predicate accepts labels but never numbers or empty values', () => {
  assert.equal(isLabeledRecipient('Ad to Text'), true)
  assert.equal(isLabeledRecipient('4181'), false)
  assert.equal(isLabeledRecipient('+12026174181'), false)
  assert.equal(isLabeledRecipient('  Ad to Text'), false)
  assert.equal(isLabeledRecipient(''), false)
})


test('exact CRM readers use exact IDs and the join helper uses the authorized read only', async () => {
  const calls: string[] = []
  const read = async (path: string) => {
    calls.push(path)
    if (path === '/conversations/messages/message-1') return {message: recordOf()}
    if (path === '/conversations/conversation-1') return conversation()
    throw new Error('unexpected read ' + path)
  }
  const base = signed(customMessage())
  const {message: _m, conversation: _c, ...rest} = base
  const out = await joinSignedInboundFromCrm({...rest, route: {...rest.route, messageRead: 'message'}, read})
  assert.equal(out.decision, 'joined')
  assert.deepEqual(calls, ['/conversations/messages/message-1', '/conversations/conversation-1'])

  const byThread = await fetchExactCrmMessage(async (path: string) => {
    assert.equal(path, '/conversations/conversation-1/messages')
    return {messages: [recordOf({id: 'another'}), recordOf()]}
  }, {locationId: LOC, contactId: CONTACT, conversationId: CONV, messageId: MSG}, 'conversation')
  assert.equal(byThread.record.id, MSG)
  await assert.rejects(() => fetchExactCrmMessage(async () => ({messages: [recordOf(), recordOf()]}),
    {locationId: LOC, contactId: CONTACT, conversationId: CONV, messageId: MSG}, 'conversation'),
    (e: InboundJoinBlocked) => e.reason === 'exact-conversation-message-not-unique')
  await assert.rejects(() => fetchExactCrmConversation(async () => conversation({contactId: 'other'}),
    {locationId: LOC, contactId: CONTACT, conversationId: CONV, messageId: MSG}),
    (e: InboundJoinBlocked) => e.reason === 'exact-conversation-read-mismatch')
})

test('a late stop on a labeled line still joins with an equally old line receipt', () => {
  const old = NOW - 3 * 86_400_000, sent = new Date(old - 1000).toISOString()
  const input = signed({...customMessage(), to: LABEL, body: 'STOP', dateAdded: sent})
  input.message = {...input.message, observedAtMs: old, record: recordOf({to: LABEL, body: 'STOP', dateAdded: sent})}
  input.conversation.observedAtMs = old
  input.delivery = delivery({observedAtMs: old, dateAdded: sent})
  assert.equal(joinSignedInboundMessage(input).decision, 'joined')
})

// ---- the inbound-app-account record: HighLevel stores the account's name, never a number ----
// The sample is byte for byte the one onboarding's tests use.
const APP = JSON.parse(readFileSync('tests/fixtures/inbound-app-account.json', 'utf8'))
const APP_NAME: string = APP.delivery.recipientLabel
const APP_LINE: string = APP.routeNumber

type AppChange = {event?: object; record?: object; delivery?: object; route?: object}

function appInput(change: AppChange = {}, copy: object = APP.signed) {
  const {key, privateKey} = keys()
  const raw = Buffer.from(JSON.stringify({...copy, ...change.event}))
  return {
    rawBody: raw, signature: cryptoSign(null, raw, privateKey).toString('base64'), kid: key.kid, key,
    nowMs: APP.nowMs,
    route: {locationId: 'lab', campaignId: 'campaign-1', revision: 1, number: APP_LINE, pilot: true, messageRead: 'managed', ...change.route},
    message: {evidenceRef: 'fixture:message:1', observedAtMs: APP.nowMs, record: {...APP.crmRecordAsPosted, ...change.record}},
    conversation: {evidenceRef: 'fixture:conversation:1', observedAtMs: APP.nowMs, record: {id: 'thread', locationId: 'lab', contactId: 'lead'}},
    delivery: {...APP.delivery, ...change.delivery},
  } as any
}

function appJoins(change: AppChange = {}) {
  const out = joinSignedInboundMessage(appInput(change))
  assert.equal(out.decision, 'joined')
  return out as Extract<typeof out, {decision: 'joined'}>
}

test('the shared inbound-app-account sample joins and resolves to the route number', () => {
  const out = appJoins() // signed copy: the account's name; posted record: the route number
  assert.equal(out.event.to, APP_LINE)
  assert.equal(out.evidence.deliveryEvidenceRef, APP.delivery.evidenceRef)
  assert.doesNotMatch(JSON.stringify([out.event, out.evidence]), /received on/i)
  // the sample's readbacks name the route number, as the merge requires
  assert.equal(mergeInboundAuthority(out, APP.permission, APP.ownership, APP.nowMs, 'ABCD').replyPermitted, true)
})

test('each fault in an app-account text is refused with a named reason', () => {
  const phoneLike = 'Store 2025550100'
  const faults: [string, AppChange][] = [
    ['empty provider id', {event: {conversationProviderId: ''}, record: {conversationProviderId: ''}, delivery: {conversationProviderId: ''}}],
    ['provider id, record', {record: {conversationProviderId: 'provider-other'}}],
    ['provider id, receipt', {delivery: {conversationProviderId: 'provider-other'}}],
    ['route not managed', {route: {messageRead: 'message'}}],
    ['record sender', {record: {from: '+12025550133'}}],
    ['record contact', {record: {contactId: 'other'}}],
    ['record thread', {record: {conversationId: 'other'}}],
    ['record location', {record: {locationId: 'elsewhere'}}],
    ['record direction', {record: {direction: 'outbound'}}],
    ['record time', {record: {dateAdded: new Date(APP.nowMs + 3000).toISOString()}}],
    ['record type', {record: {messageType: 'TYPE_EMAIL', type: 3}}],
    ['receipt message', {delivery: {messageId: 'other'}}],
    ['receipt thread', {delivery: {conversationId: 'other'}}],
    ['receipt contact', {delivery: {contactId: 'other'}}],
    ['receipt location', {delivery: {locationId: 'elsewhere'}}],
    ['receipt sender', {delivery: {from: '+12025550133'}}],
    ['receipt time', {delivery: {dateAdded: new Date(APP.nowMs - 4000).toISOString()}}],
    ['receipt stale', {delivery: {observedAtMs: APP.nowMs - 120_001}}],
    ['receipt channel', {delivery: {channel: 'Email'}}],
    ['receipt direction', {delivery: {direction: 'outbound'}}],
    ['receipt shares message evidence', {delivery: {evidenceRef: 'fixture:message:1'}}],
    ['receipt shares conversation evidence', {delivery: {evidenceRef: 'fixture:conversation:1'}}],
    ['another name', {delivery: {recipientLabel: 'Other Store'}}],
    ['a to key', {delivery: {to: APP_LINE}}],
    // the posted record must carry the route number: not the name it was read with, not another number
    ['posted record still names the account', {record: {to: APP_NAME}}],
    ['posted record names another number', {record: {to: '+12025550133'}}],
    ['an extra key', {delivery: {extra: 'anything'}}],
    ['a name that looks like a phone', {event: {to: phoneLike}, record: {to: phoneLike}, delivery: {recipientLabel: phoneLike}}],
  ]
  appJoins() // control: a refusal below cannot pass just because the kind is unknown
  for (const [label, change] of faults) {
    assert.throws(() => joinSignedInboundMessage(appInput(change)),
      (e: unknown) => e instanceof InboundJoinBlocked && Boolean(e.reason), label)
  }
})

test('an app-account receipt does not move a text sent to another number onto this line', () => {
  appJoins() // control
  const other = '+12025550133'
  let out: {decision: string} | undefined
  try { out = joinSignedInboundMessage(appInput({event: {to: other}, record: {to: other}})) }
  catch (e) { assert.ok(e instanceof InboundJoinBlocked) }
  assert.notEqual(out?.decision, 'joined')
})

test('the old inbound-sms-destination kind still demands the number', () => {
  const old = {kind: 'inbound-sms-destination'}
  appJoins({delivery: {...old, to: APP_LINE}}) // control
  for (const delivery of [old, {...old, to: '+12025550133'}, {...old, to: APP_NAME}]) {
    assert.throws(() => joinSignedInboundMessage(appInput({delivery})), (e: unknown) => e instanceof InboundJoinBlocked)
  }
})

// ---- the signed copy as measured: "Custom", no `to`, no `from` ----

test('the measured app copy joins, resolves to the route number and takes its sender from the record', () => {
  assert.equal('to' in APP.signedAsMeasured || 'from' in APP.signedAsMeasured, false)
  for (const event of [{}, {to: null, from: null}, {to: '', from: ''}]) {
    const out = joinSignedInboundMessage(appInput({event}, APP.signedAsMeasured))
    assert.equal(out.decision, 'joined')
    if (out.decision !== 'joined') return
    assert.equal(out.event.to, APP_LINE)
    assert.equal(out.event.from, APP.crmRecordAsPosted.from)
  }
})

test('the measured app copy is refused by name for each fault', () => {
  const phoneLike = 'Store 2025550100'
  const faults: [string, AppChange, string][] = [
    ['SMS without from', {event: {messageType: 'SMS', to: APP_NAME}}, 'invalid-sender'],
    ['SMS without to', {event: {messageType: 'SMS', from: APP.crmRecordAsRead.from}}, 'invalid-recipient'],
    ['no provider id', {event: {conversationProviderId: ''}, record: {conversationProviderId: ''}, delivery: {conversationProviderId: ''}}, 'custom-sms-provider-missing'],
    ['old kind, no signed to', {delivery: {kind: 'inbound-sms-destination', to: APP_LINE}}, 'app-copy-needs-app-account-receipt'],
    ['record not kind 20', {record: {messageType: 'TYPE_SMS', type: 2}}, 'message-subtype-mismatch'],
    ['phone-like name', {delivery: {recipientLabel: phoneLike}}, 'opaque-recipient-label-mismatch'],
    ['receipt sender differs', {delivery: {from: '+12025550133'}}, 'delivery-identity-mismatch'],
    ['record sender missing', {record: {from: ''}}, 'invalid-sender'],
    ['signed sender differs', {event: {from: '+12025550133'}}, 'message-content-mismatch'],
    ['signed name differs', {event: {to: 'Other Store'}}, 'inbound-label-line-receipt-mismatch'],
  ]
  assert.equal(joinSignedInboundMessage(appInput({}, APP.signedAsMeasured)).decision, 'joined') // control
  for (const [label, change, reason] of faults) {
    assert.throws(() => joinSignedInboundMessage(appInput(change, APP.signedAsMeasured)),
      (e: unknown) => e instanceof InboundJoinBlocked && e.reason === reason, label)
  }
  const none = appInput({}, APP.signedAsMeasured)
  delete none.delivery
  assert.throws(() => joinSignedInboundMessage(none),
    (e: unknown) => e instanceof InboundJoinBlocked && e.reason === 'app-copy-needs-app-account-receipt')
})

// ---- empty-object to/from on the signed app copy: not given for subtype 20 only ----

const PROFILE: Profile = {
  conversationResponder: 'native_ghl', enabled: true, permissionRevision: 'first', pilotOnly: false,
  tenantId: 'sample-tenant', commandOrigin: 'https://private.example', companyId: 'example', ownerSubject: 'owner',
  ownerChatId: 'private', workspaceId: 'sales', locationId: 'lab', installationId: 'local', domain: 'page.example',
  lines: [APP_LINE], calendars: [], companyName: 'Example', locationName: 'Demo', guideBase: '',
  publicBase: 'https://visits.example/api/ad-to-text',
}

test('an empty-object to and from on a custom SMS joins as not given', () => {
  const out = joinSignedInboundMessage(appInput({event: {to: {}, from: {}}}, APP.signedAsMeasured))
  assert.equal(out.decision, 'joined')
  if (out.decision !== 'joined') return
  assert.equal(out.event.to, APP_LINE)
  assert.equal(out.event.from, APP.crmRecordAsPosted.from)
})

test('an empty-object to and from on a type 2 SMS is still refused', () => {
  assert.equal(joinSignedInboundMessage(appInput({event: {to: {}, from: {}}}, APP.signedAsMeasured)).decision, 'joined') // control
  const standard = {
    event: {messageType: 'SMS', messageTypeId: 2, messageTypeString: 'TYPE_SMS', to: {}, from: {}},
    record: {messageType: 'TYPE_SMS', type: 2, messageTypeString: 'TYPE_SMS'},
  }
  assert.throws(() => joinSignedInboundMessage(appInput(standard, APP.signedAsMeasured)),
    (e: unknown) => e instanceof InboundJoinBlocked && e.reason === 'invalid-sender')
})

test('a non-empty object for from or to is still refused', () => {
  const faults: [string, Record<string, unknown>, string][] = [
    ['from', {from: {number: '+12025550111'}, to: {}}, 'invalid-sender'],
    ['to', {from: {}, to: {name: 'Sample Store'}}, 'invalid-recipient'],
  ]
  for (const [label, event, reason] of faults) {
    assert.throws(() => joinSignedInboundMessage(appInput({event}, APP.signedAsMeasured)),
      (e: unknown) => e instanceof InboundJoinBlocked && e.reason === reason, label)
  }
})

test('an empty-object app text resolves no line when the location has two managed numbers', () => {
  const two: Profile = {...PROFILE, lines: [APP_LINE, '+12025550199']}
  const db = setup(new Database(':memory:'))
  const original = verifySignedInboundMessage(appInput({event: {to: {}, from: {}}}, APP.signedAsMeasured)).message
  assert.equal(original.to, '') // {} counts as not given
  let observed = Date.now()
  const resolve = (...routes: [string, string, string][]) => {
    reportRoutes(db, two, {pilot: two.pilotOnly, contactDigest: digest(JSON.stringify([])), observed: observed++,
      routes: routes.map(([campaignId, prefix, number]) => ({campaignId, prefix, number, revision: 1, expires: Date.now() + 90000}))})
    return resolveSignedInboundRoute(db, two, {to: original.to, locationId: original.locationId, body: original.body},
      APP.delivery, Date.now(), APP_LINE)
  }
  assert.equal(resolve(['one', 'ABCD', APP_LINE])?.number, APP_LINE) // control: one managed number
  assert.equal(resolve(['one', 'ABCD', APP_LINE], ['two', 'WXYZ', '+12025550199']), null) // two managed numbers
  db.close()
})

test('a non-pilot contact is unchanged: the pilot gate still refuses outside the approved list', () => {
  const pilot: Profile = {...PROFILE, pilotOnly: true, pilotContactIds: ['lead']}
  const out = joinSignedInboundMessage(appInput({event: {to: {}, from: {}}}, APP.signedAsMeasured))
  assert.equal(out.decision, 'joined')
  if (out.decision !== 'joined') return
  requirePilotContact(PROFILE, {...out.event}) // non-pilot installation: no gate, unchanged
  assert.doesNotThrow(() => requirePilotContact(pilot, {...out.event})) // approved pilot contact
  assert.throws(() => requirePilotContact({...pilot, pilotContactIds: ['approved-contact']}, {...out.event}),
    (e: unknown) => e instanceof Issue && e.message === 'This contact is outside the approved pilot.' && e.status === 403)
})
