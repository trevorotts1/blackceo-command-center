/**
 * Real signed-inbound runtime seam (SWARM-1415 items 6/7 + finish-1431 wiring).
 *
 * The only entry is the already-authorized EVENT POST
 * /api/ad-to-text/events/inbound carrying the strict marked envelope
 * (schema 'ats.ghl.signed-inbound-envelope.v1'), authenticated with the
 * events/inbound HMAC action. The envelope carries the original GHL raw
 * callback bytes/signature/kid plus independent exact observations.
 * This module verifies the provider signature, derives the route from the
 * current signed route report, joins exact message/conversation reads through
 * item 7, applies the item 6 SMS-subtype gate to the exact message record, and
 * merges independent permission/ownership readback into the existing
 * events.incoming claim transaction. It never sends, assigns or replies.
 */
import {readFileSync} from 'node:fs';
import {
  InboundJoinBlocked,
  isLabeledRecipient,
  joinSignedInboundMessage,
  STOP,
  verifySignedInboundMessage,
  type CrmConversationRecord,
  type CrmMessageRecord,
  type ExactObservation,
  type InboundDeliveryReceipt,
  type InboundRoute,
  type InboundVerificationKey,
  type JoinedInbound,
} from './inbound-join';
import {smsMessageTypeId} from './sms-trigger';
import {parseCode} from './sms.mjs';
import {heldKind} from './optout.mjs';
import {incoming,codeReferencePrefixes} from './events';
import {type DB, type Profile, Issue, requireThat, digest} from './store';
import {scope} from './service-auth';

const E164 = /^\+[1-9]\d{7,14}$/;
const OWNERS = new Set(['none', 'human', 'native_ghl', 'openclaw', 'other-bot', 'suppressed', 'crm_sender_pro']);
const FRESH_MS = 120_000;

/** Explicit marker for a signed-inbound envelope carried by events/inbound. */
export const SIGNED_INBOUND_ENVELOPE_SCHEMA='ats.ghl.signed-inbound-envelope.v1';
const SIGNED_INBOUND_ENVELOPE_KEYS=new Set(['schema','signedInbound','serviceScope','requestNonce']);
const SIGNED_INBOUND_PAYLOAD_KEYS=new Set(['rawBody','signature','kid','message','conversation','delivery','permission','ownership','nowMs']);

export type SignedInboundBodyKind='legacy'|'signed'|'invalid';

/**
 * Strictly classify a service-authenticated events/inbound body. The schema is
 * the only domain separator from legacy events: an absent schema is exactly
 * the old incoming() path; the exact schema routes to acceptSignedInbound and
 * never falls back; any other schema or malformed marked envelope is invalid.
 */
export function classifySignedInboundBody(value:unknown):SignedInboundBodyKind{
 if(!value||typeof value!=='object'||Array.isArray(value))return 'legacy';
 const record=value as Record<string,unknown>;
 if(!Object.hasOwn(record,'schema')){
  // An envelope-shaped body missing its marker is not legacy: fail closed.
  if(Object.hasOwn(record,'signedInbound'))return 'invalid';
  return 'legacy';
 }
 if(record.schema!==SIGNED_INBOUND_ENVELOPE_SCHEMA)return 'invalid';
 for(const key of Object.keys(record))if(!SIGNED_INBOUND_ENVELOPE_KEYS.has(key))return 'invalid';
 const payload=record.signedInbound;
 if(!payload||typeof payload!=='object'||Array.isArray(payload))return 'invalid';
 for(const key of Object.keys(payload as Record<string,unknown>))if(!SIGNED_INBOUND_PAYLOAD_KEYS.has(key))return 'invalid';
 return 'signed';
}

/**
 * Production route wrapper: strip any caller-supplied nowMs before
 * acceptSignedInbound so freshness always compares against server Date.now().
 * Unit tests can still call acceptSignedInbound directly with an injected nowMs.
 */
export function signedInboundServerTimePayload(payload:Record<string,unknown>):SignedInboundPayload{
 const {nowMs:_callerNowMs,...rest}=payload;
 return rest as unknown as SignedInboundPayload;
}

/** Independent permission readback for the exact conversation/line. */
export type InboundPermissionRead = {
  locationId: string;
  contactId: string;
  conversationId: string;
  receivingNumber: string;
  replyPermitted: boolean;
  globalDnd: boolean;
  smsDnd: boolean;
  locationSuppressed: boolean;
  smsOptOut: boolean;
  observedAtMs: number;
};

/** Independent ownership readback for the exact conversation. */
export type InboundOwnershipRead = {
  locationId: string;
  contactId: string;
  conversationId: string;
  receivingNumber: string;
  owner: string;
  activeAgentId?: string | null;
  observedAtMs: number;
};

export type SignedInboundPayload = {
  rawBody: string;
  signature: string;
  kid: string;
  message: ExactObservation<CrmMessageRecord>;
  conversation: ExactObservation<CrmConversationRecord>;
  delivery?: InboundDeliveryReceipt | null;
  permission: InboundPermissionRead;
  ownership: InboundOwnershipRead;
  nowMs?: number;
};

export type SignedInboundOutcome = {decision: string; reason?: string; code?: string | null; variant?: string | null;
  claimId?: string; conversationResponder?: string; expiresAtUnix?: number; campaignId?: string; revision?: number; pilotRestart?: boolean; restartAgentId?: string};

export function loadGhlVerificationKey(kid: string, nowMs = Date.now()): InboundVerificationKey | null {
  if (typeof kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(kid)) return null;
  const file = process.env.AD_TO_TEXT_GHL_KEYRING;
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {keys?: Record<string, unknown>};
    const record = parsed?.keys?.[kid] as Partial<InboundVerificationKey> | undefined;
    if (!record || record.kid !== kid || record.algorithm !== 'Ed25519' || record.active !== true ||
        typeof record.publicKey !== 'string' || !record.publicKey ||
        typeof record.expiresAt !== 'number' || record.expiresAt * 1000 <= nowMs) return null;
    return record as InboundVerificationKey;
  } catch {
    return null;
  }
}

/** Current route report (receiver-status) lookup. A callback never supplies the route. */
export function resolveSignedInboundRoute(db: DB, p: Profile, message: {to: string; locationId: string; body?: string; contactId?:string; conversationId?:string},
                                           delivery: InboundDeliveryReceipt | null | undefined, nowMs = Date.now(), recordTo?: string): InboundRoute | null {
  const key = digest(JSON.stringify([scope(p), p.pilotOnly, [...(p.pilotContactIds || [])].sort()]));
  const row = db.prepare('SELECT observed,data FROM ats_routes WHERE subject=?').get(key) as
    {observed: number; data: string} | undefined;
  if (!row || row.observed <= nowMs - 90000) return null;
  let entries: [string, [number, string, string, number]][] = [];
  try { entries = JSON.parse(row.data) as [string, [number, string, string, number]][]; } catch { return null; }
  if (!Array.isArray(entries)) return null;
  const live = entries.filter((entry): entry is [string, [number, string, string, number]] =>
    Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1]) &&
    typeof entry[1][0] === 'number' && typeof entry[1][1] === 'string' && typeof entry[1][3] === 'number' &&
    entry[1][3] > nowMs);
  // Two literal recipients must agree. A label on either side needs an
  // independent delivery to select the line. The exact join below still
  // verifies the receipt's identity, freshness, evidence and SMS subtype.
  // A texting app's copy signs no `to` (''): the app record's name and the posted record decide.
  const signedTo = message.to || (delivery?.kind === 'inbound-app-account' ? delivery.recipientLabel : '');
  const recipients = [signedTo, recordTo === undefined ? signedTo : recordTo];
  const direct = E164.test(signedTo) && recipients[1] === signedTo;
  let line = signedTo;
  if (!direct) {
    if (!delivery || !isLabeledRecipient(delivery.recipientLabel) ||
        !recipients.includes(delivery.recipientLabel)) return null;
    // An app record names no line, so only a location with one live route number can take it.
    const numbers = new Set(live.map(entry => entry[1][1]));
    const to = delivery.kind !== 'inbound-app-account' ? delivery.to :
      !('to' in delivery) && numbers.size === 1 ? [...numbers][0] : undefined;
    if (typeof to !== 'string' || !E164.test(to) ||
        recipients.some(seen => seen !== to && seen !== delivery.recipientLabel)) return null;
    line = to;
  }
  let candidates = live.filter(entry => entry[1][1] === line);
  // Several active campaigns can share one receiving line. The signed body's
  // Priority Code prefix is the only discriminator that is not caller-defined
  // (the route report carries each campaign's frozen prefix): exactly one
  // matching prefix wins. A code-free continuation needs a unique active thread.
  if (candidates.length > 1 && typeof message.body === 'string') {
    const byPrefix = candidates.filter(entry => parseCode(message.body!, entry[1][2]) !== null);
    if (byPrefix.length === 1) candidates = byPrefix;
    else if (!byPrefix.length && message.contactId && message.conversationId &&
        !codeReferencePrefixes(message.body).length && !/\bpriority\s+code\b/i.test(message.body)) {
      const owned=db.prepare("SELECT campaign FROM ats_owner WHERE location=? AND contact=? AND thread=?")
        .get(p.locationId,message.contactId,message.conversationId) as {campaign:string}|undefined;
      // This only chooses a route. The subsequent exact CRM join, pin and permission checks remain mandatory.
      candidates=candidates.filter(([id])=>id===owned?.campaign);
      // A stop blocks the contact for every campaign, so any route on the line can record it.
      if(!candidates.length && (STOP.test(message.body) || heldKind(message.body) === 'stop')) candidates=live.filter(entry=>entry[1][1]===line).slice(0,1);
    }
  }
  if (candidates.length !== 1) return null;
  const [campaignId, [revision, number]] = candidates[0];
  if (message.locationId !== p.locationId) return null;
  return {locationId: p.locationId, campaignId, revision, number, pilot: p.pilotOnly === true,
    messageRead: direct ? 'message' : 'managed'};
}

function requireBoolean(value: unknown, name: string) {
  if (typeof value !== 'boolean') throw new Issue('Inbound permission readback is incomplete: ' + name + '.', 403);
}

/**
 * Merge the independent permission/ownership readback into the exact joined
 * event. The formulas mirror the canonical Python highlevel_sms derivation
 * (base/onb/crm/inbound.py:232-248) without reading any provider setting here.
 */
export function mergeInboundAuthority(joined: JoinedInbound, permission: InboundPermissionRead,
                                      ownership: InboundOwnershipRead, nowMs = Date.now(), prefix = '', adText?: string) {
  const event = joined.event;
  if (!permission || !ownership) throw new Issue('Inbound permission or ownership readback is missing.', 403);
  const optOut = permission?.smsOptOut === true || joined.messageRecord.status === 'opt_out' ||
    event.status === 'opt_out' || heldKind(event.body, prefix) === 'stop';
  for (const seen of [permission, ownership]) {
    if (seen.locationId !== event.locationId || seen.contactId !== event.contactId ||
        seen.conversationId !== event.conversationId || seen.receivingNumber !== event.to) {
      throw new Issue('Inbound permission or ownership readback is for another conversation.', 403);
    }
    if (!Number.isSafeInteger(seen.observedAtMs) || seen.observedAtMs - nowMs > FRESH_MS ||
        (!optOut && nowMs - seen.observedAtMs > FRESH_MS)) {
      throw new Issue('Inbound permission or ownership readback is stale.', 403);
    }
    if (seen.observedAtMs < event.atMs) throw new Issue('Inbound readback predates the message.', 403);
  }
  for (const name of ['replyPermitted', 'globalDnd', 'smsDnd', 'locationSuppressed', 'smsOptOut'] as const) {
    requireBoolean((permission as unknown as Record<string, unknown>)[name], name);
  }
  if (typeof ownership.owner !== 'string' || !OWNERS.has(ownership.owner)) {
    throw new Issue('Inbound ownership value is unknown.', 403);
  }
  const suppressed = permission.globalDnd || permission.smsDnd || permission.locationSuppressed ||
    ownership.owner === 'suppressed' || optOut;
  // "asked" and "unsure" stop the reply without recording an opt-out: the private receiver holds them.
  const held = heldKind(event.body, prefix, adText) !== 'ordinary';
  if (!suppressed && !held && ownership.owner === 'none' && ownership.activeAgentId != null) {
    throw new Issue('Inbound conversation ownership conflicts with an active agent.', 403);
  }
  const replyPermitted = permission.replyPermitted && !suppressed && !held;
  const activeAgentId = ownership.owner === 'openclaw' ? ownership.activeAgentId :
    ownership.owner === 'native_ghl' && typeof ownership.activeAgentId === 'string' &&
    ownership.activeAgentId.trim() ? ownership.activeAgentId.trim() : undefined;
  return {
    replyPermitted, suppressed, optOut, owner: ownership.owner,
    ...(activeAgentId ? {activeAgentId} : {}),
  };
}

/**
 * One joined signed inbound: verify raw GHL bytes, resolve the current route,
 * join exact observations, require the item 6 SMS subtype 2/20, merge the
 * independent permission/ownership facts and hand off to events.incoming.
 * Caller holds the immediate DB transaction and the service nonce consumption.
 */
export function acceptSignedInbound(db: DB, p: Profile, payload: SignedInboundPayload): SignedInboundOutcome {
  requireThat(payload && typeof payload === 'object' && !Array.isArray(payload), 'Send the signed inbound envelope.', 400);
  const nowMs = Number.isSafeInteger(payload.nowMs) ? payload.nowMs as number : Date.now();
  requireThat(typeof payload.rawBody === 'string' && Buffer.byteLength(payload.rawBody, 'utf8') <= 65536,
    'Signed inbound body is too large.', 413);
  requireThat(typeof payload.signature === 'string' && payload.signature.length <= 512 &&
    typeof payload.kid === 'string', 'Signed inbound signature is missing.', 403);
  const key = loadGhlVerificationKey(payload.kid, nowMs);
  if (!key) throw new Issue('Signed inbound verification key is unavailable.', 403);
  let original;
  try {
    original = verifySignedInboundMessage({rawBody: payload.rawBody, signature: payload.signature,
      kid: payload.kid, key, nowMs}).message;
  } catch (e) {
    if (e instanceof InboundJoinBlocked) throw new Issue('Signed inbound message did not verify.', 403);
    throw e;
  }
  const route = resolveSignedInboundRoute(db, p, original, payload.delivery, nowMs, payload.message?.record?.to);
  if (!route) throw new Issue('Waiting for a current private receiver and matching SMS route.', 409);
  let joined: JoinedInbound;
  try {
    const result = joinSignedInboundMessage({rawBody: payload.rawBody, signature: payload.signature,
      kid: payload.kid, key, nowMs, route, message: payload.message, conversation: payload.conversation,
      delivery: payload.delivery ?? null, optOut: payload.permission?.smsOptOut === true});
    if (result.decision === 'ignore') return {decision: 'ignore', reason: result.reason};
    joined = result;
  } catch (e) {
    if (e instanceof InboundJoinBlocked) throw new Issue('Signed inbound join refused: ' + e.reason, 403);
    throw e;
  }
  // Item 6 at the real claim boundary: admit only the two reviewed SMS spellings
  // (2 standard / 20 custom-provider) from the exact message record.
  const smsKind = smsMessageTypeId(joined.messageRecord);
  if (smsKind !== 2 && smsKind !== 20) throw new Issue('Signed inbound SMS subtype is unsupported.', 403);
  const prefix = (db.prepare('SELECT prefix FROM ats_campaign WHERE id=?').get(route.campaignId) as
    {prefix: string} | undefined)?.prefix;
  // The approved customer message is the one frozen in this revision's job, not the owner's later draft.
  const run = db.prepare('SELECT job FROM ats_run WHERE campaign=? AND revision=?').get(route.campaignId, route.revision) as
    {job: string} | undefined;
  const authority = mergeInboundAuthority(joined, payload.permission, payload.ownership, nowMs, prefix,
    run && JSON.parse(run.job).answers?.draft);
  // This fourth argument is server-derived and cannot be supplied by a legacy event body.
  const expires=Math.min(joined.event.atMs,payload.permission.observedAtMs,payload.ownership.observedAtMs)+FRESH_MS;
  const appText=payload.delivery?.kind==='inbound-app-account';
  return incoming(db, p, {...joined.event, ...authority, ...(appText?{appText}:{})},expires) as SignedInboundOutcome;
}
