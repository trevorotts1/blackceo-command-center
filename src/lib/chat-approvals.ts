/**
 * chat-approvals.ts — the owner's yes, given in chat instead of on the web page.
 *
 * THE RULE. The agent relays a chat decision (MC_API_TOKEN bearer), but Command
 * Center never takes the agent's word for it. It reads the owner's message
 * itself from the gateway's own inbound record (gateway-inbound.ts, read-only)
 * and mints ONLY when every check passes:
 *   1. the message exists in the gateway record;
 *   2. its chat is the tenant's registered owner chat (resolveOwnerChatId())
 *      OR the request's own requester chat, where the work was asked for;
 *   3. its sender is that chat's own person and not a bot;
 *   4. it was sent after the request was created and before the request expired;
 *   5. its text is a clear yes (approve) or a clear change request, matching the
 *      decision claimed, in English;
 *   6. it is bound to THIS request: a reply to the agent's approval message that
 *      carries this request's code, or text containing the short code, or an
 *      inline-button callback naming the full request id, or the owner has
 *      exactly this one pending request.
 * ANY CHANNEL (the Dec 2 rule). Telegram and the OpenClaw chat keep the
 * gateway-record check. Every other channel cannot be re-read on this box, so
 * its answer is stored as RECORDED CONSENT: the client's own words, the sender
 * and the time the agent relays, on the approval record, class
 * `recorded_consent_not_cryptographically_sealed`. Money is the exception:
 * a `paid_asset_budget` still needs the verified gateway chat or the page, and
 * on the webchat lane only the OWNER's own session may carry it (DEC8 G22 / D3:
 * any allowed team member may answer, money stays owner-only; no owner session
 * known means money on webchat fails closed).
 * A gateway-verified approval is minted exactly as the web Approve does (same
 * scope and plan binding, authenticated_platform_record), idempotent on the
 * message reference.
 *
 * HONEST LIMIT. An agent with shell on the box could in theory tamper with the
 * local stores this reads. This stops the realistic failure: an agent claiming,
 * guessing or hallucinating an approval, because there is then no real owner
 * message for Command Center to find.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { queryAll, queryOne, run, transaction } from '@/lib/db';
import type { TenantContext } from '@/lib/auth/tenant-context';
import { resolveOwnerChatId, resolveWorkspaceBase } from '@/lib/notify';
import { PLAN_HASH_RE, OWNER_REQUEST_REF_PREFIX } from '@/lib/launch-approvals';
import { approvalExpiry, capAmountText, refuseMirroredRow, shortCodeOf, toRequest, type Row, type RequestResult } from '@/lib/approval-requests';
import { readTelegramInbound, readWebchatInbound, type InboundMessage } from '@/lib/gateway-inbound';
import { announceHandledElsewhere } from '@/lib/jobs/trust-engine';

/** Channels whose inbound record Command Center can read itself (gateway-verified). */
export const GATEWAY_CHANNELS = ['telegram', 'webchat'] as const;
export type GatewayChannel = (typeof GATEWAY_CHANNELS)[number];
/** Any lowercase channel slug (the helper's own rule): an answer from any channel counts. */
const CHANNEL_RE = /^[a-z0-9_-]{1,32}$/;
/** The helper's recorded-consent class, used when no gateway record can be read. */
const RECORDED_CONSENT = 'recorded_consent_not_cryptographically_sealed';
export type ChatDecision = 'approve' | 'changes';

/** Messages may not be dated meaningfully in the future (clock skew allowance). */
const SKEW_MS = 120_000;

const refuse = (status: number, error: string, detail: string): RequestResult => ({ status, payload: { error, detail } });

// ---------------------------------------------------------------- text reading

const NEGATION = new Set(['no', 'nope', 'not', 'dont', "don't", 'never', 'stop', 'wait', 'hold', 'cancel', 'nah']);
const CHANGE_WORDS = new Set(['change', 'changes', 'edit', 'revise', 'redo', 'fix', 'rewrite', 'tweak', 'reject', 'rejected', 'decline', 'declined', 'no', 'nope', 'nah']);
const APPROVE_CORE = new Set(['approve', 'approved', 'yes', 'yep', 'yeah', 'y', 'ok', 'okay', 'k', 'sure', 'go', 'good', 'great', 'perfect', 'lgtm', 'confirm', 'confirmed', '👍', '✅', '👌']);
const APPROVE_FILLER = new Set(['it', 'this', 'that', 'please', 'thanks', 'thank', 'you', 'do', 'the', 'plan', 'and', 'ahead', 'looks', 'sounds', 'all', 'right', 'is', 'its', "it's", 'i', 'send', 'publish', 'post', 'ship', 'proceed', 'now', 'them', 'these', 'code']);

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function tokens(text: string, code: string, amount: string | null, currency: string | null): string[] {
  let t = text.toLowerCase().replace(new RegExp(`\\b${code}\\b`, 'gi'), ' ');
  // Only THIS request's own amount ("$25.00", optionally "USD") is set aside so
  // a restated amount is not judged as a word. Every other word stays,
  // including "not", "nah" and "now", so negation is never hidden.
  if (amount) {
    const flexible = escapeRe(amount.toLowerCase()).replace(/\s+/g, '\\s*').replace(/,/g, ',?');
    const ccy = currency ? `(?:\\s*${escapeRe(currency.toLowerCase())}\\b)?` : '';
    t = t.replace(new RegExp(`${flexible}${ccy}`, 'gu'), ' ');
  }
  return t
    .replace(/[^\p{L}\p{N}\p{Extended_Pictographic}'’✅]+/gu, ' ')
    .replace(/’/g, "'")
    .split(/\s+/)
    .filter(Boolean);
}

/** What the owner's words mean. `callback` carries the full request id from an inline button. */
export function interpretOwnerText(
  text: string, requestId: string, amount: string | null = null, currency: string | null = null,
): { meaning: 'approve' | 'changes' | 'unclear'; callbackFor: string | null } {
  const cb = /^\s*(?:callback_data:\s*)?apr:([0-9a-f-]{36}):(approve|changes)\s*$/i.exec(text);
  if (cb) return { meaning: cb[2].toLowerCase() === 'approve' ? 'approve' : 'changes', callbackFor: cb[1].toLowerCase() };
  const toks = tokens(text, shortCodeOf(requestId), amount, currency);
  if (toks.length === 0 || toks.length > 14) return { meaning: 'unclear', callbackFor: null };
  if (toks.some((t) => CHANGE_WORDS.has(t))) return { meaning: 'changes', callbackFor: null };
  if (toks.some((t) => NEGATION.has(t))) return { meaning: 'unclear', callbackFor: null };
  if (toks.every((t) => APPROVE_CORE.has(t) || APPROVE_FILLER.has(t)) && toks.some((t) => APPROVE_CORE.has(t))) {
    return { meaning: 'approve', callbackFor: null };
  }
  return { meaning: 'unclear', callbackFor: null };
}

const hasCode = (text: string, code: string): boolean =>
  new RegExp(`(?<![0-9a-f])${code}(?![0-9a-f])`, 'i').test(text);

/**
 * The onboarding check (approval_record.py) splits a string scope at its commas, so a comma inside
 * relayed text would cut that text into approval words. Written as \u002c inside a JSON string, a
 * comma reads back the same and cannot be split at. Only the commas between fields stay.
 */
const unsplittable = (json: string): string =>
  json.replace(/"(?:[^"\\]|\\.)*"/g, (s) => s.replace(/,/g, '\\u002c'));

// -------------------------------------------------------------------- decision

interface Parsed {
  channel: string; conversationId: string; messageId: string; decision: ChatDecision; note: string;
  /** The helper's audit fields (Onboarding owner_approval.py:371-378). Kept, never trusted as proof. */
  verbatimText: string; senderRef: string; receivedAt: string; verificationClass: string;
}

/**
 * The keys the Dec 2 helper sends; the first four were the whole body before it.
 * Exported so dec6-f3-contract.test.ts can prove this set EQUALS the shared
 * contract file's required+optional union: a field added here without the file
 * (or the reverse) fails that test instead of drifting silently (G9).
 */
export const BODY_FIELDS = ['decision', 'channel', 'source_message_ref', 'note',
  'verification_class', 'received_at', 'verbatim_text', 'sender_ref'];

function parseBody(input: unknown): Parsed | RequestResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return refuse(400, 'invalid_body', 'send a JSON object');
  const b = input as Record<string, unknown>;
  const extra = Object.keys(b).find((k) => !BODY_FIELDS.includes(k));
  if (extra) return refuse(400, 'unknown_field', extra);
  if (b.decision !== 'approve' && b.decision !== 'changes') return refuse(400, 'invalid_decision', 'decision is approve or changes');
  const channel = typeof b.channel === 'string' ? b.channel.trim().toLowerCase() : '';
  if (!CHANNEL_RE.test(channel)) return refuse(400, 'invalid_channel', 'channel is a short lowercase name such as telegram, webchat, sms, whatsapp');
  if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > 2000)) return refuse(400, 'invalid_note', 'note is a string up to 2000 characters');
  for (const k of ['verbatim_text', 'sender_ref', 'received_at', 'verification_class'] as const) {
    if (b[k] !== undefined && typeof b[k] !== 'string') return refuse(400, `invalid_${k}`, `${k} is a string`);
  }
  const ref = typeof b.source_message_ref === 'string' ? b.source_message_ref.trim() : '';
  const first = ref.indexOf(':');
  const last = ref.lastIndexOf(':');
  if (first < 1 || last <= first || ref.slice(0, first) !== channel) {
    return refuse(400, 'invalid_source_message_ref', `expected "${channel}:<chat_or_session_id>:<message_id>"`);
  }
  const cut = (k: string, max: number) => (typeof b[k] === 'string' ? (b[k] as string).trim().slice(0, max) : '');
  return {
    channel, decision: b.decision as ChatDecision, conversationId: ref.slice(first + 1, last),
    messageId: ref.slice(last + 1), note: typeof b.note === 'string' ? b.note.trim() : '',
    verbatimText: cut('verbatim_text', 2000), senderRef: cut('sender_ref', 128),
    receivedAt: cut('received_at', 64), verificationClass: cut('verification_class', 64),
  };
}

/**
 * A money approval must be one the owner could read: the amount has to appear in
 * the bot message they replied to or in their own words (an inline button
 * carries no amount, so it cannot approve money). The
 * agent alone sets the cap, so a bare "ok" never approves an amount unseen.
 */
interface Words { text: string; replyTo: { senderIsBot: boolean; text: string } | null }

function showsAmount(row: Row, msg: Words): boolean {
  const amount = capAmountText(row.cap_minor, row.currency);
  if (!amount) return true;
  const norm = (t: string) => t.replace(/[\s,]/g, '');
  const want = norm(amount);
  const seen = [msg.text, msg.replyTo?.senderIsBot ? msg.replyTo.text : ''];
  return seen.some((t) => norm(t).includes(want));
}

function bind(row: Row, msg: Words, callbackFor: string | null, ownerPendingIds: string[]): { ok: true } | { ok: false; res: RequestResult } {
  const code = shortCodeOf(row.request_id);
  if (row.kind === 'paid_asset_budget' && !showsAmount(row, msg)) {
    return {
      ok: false,
      res: refuse(409, 'amount_not_shown',
        `A spending approval must show the amount. Send the owner a message stating ${capAmountText(row.cap_minor, row.currency)} and code ${code}, and have them reply to that message.`),
    };
  }
  if (callbackFor) {
    return callbackFor === row.request_id.toLowerCase()
      ? { ok: true }
      : { ok: false, res: refuse(409, 'message_for_other_request', 'That button belongs to a different approval request.') };
  }
  if (msg.replyTo) {
    const quoted = msg.replyTo.text;
    if (msg.replyTo.senderIsBot && hasCode(quoted, code)) return { ok: true };
    if (msg.replyTo.senderIsBot && /Code:\s*[0-9a-f]{6}\b/i.test(quoted)) {
      return { ok: false, res: refuse(409, 'message_for_other_request', 'That reply answers a different approval request.') };
    }
  }
  if (hasCode(msg.text, code)) return { ok: true };
  if (row.kind !== 'paid_asset_budget' && ownerPendingIds.length === 1 && ownerPendingIds[0] === row.request_id) return { ok: true };
  return {
    ok: false,
    res: refuse(409, 'ambiguous_request',
      `You have ${ownerPendingIds.length} approvals waiting. Reply directly to the approval message, or include the code ${code} in your answer.`),
  };
}

function readMessage(parsed: Parsed): { ok: true; msg: InboundMessage } | { ok: false; res: RequestResult } {
  const r = parsed.channel === 'telegram'
    ? readTelegramInbound(parsed.conversationId, parsed.messageId)
    : readWebchatInbound(parsed.conversationId, parsed.messageId);
  if (r.ok) return { ok: true, msg: r.message };
  const why = {
    store_unavailable: refuse(403, 'inbound_record_unavailable', 'Command Center could not read the chat record to confirm your message, so nothing was approved. Reply approve here and I will record it.'),
    message_not_found: refuse(403, 'message_not_found', 'Command Center could not find that message in the chat record, so nothing was approved.'),
    malformed: refuse(400, 'invalid_source_message_ref', 'That message reference is not valid.'),
  } as const;
  return { ok: false, res: why[r.reason] };
}

/**
 * The request's own requester chat: the chat the work was asked for. The inbox
 * has no column for it, so the agent puts it in the free `requested_by` field;
 * a chat-id-shaped value (digits, optionally negative) is that chat.
 */
function requesterChatOf(row: Row): string | null {
  const v = (row.requested_by ?? '').trim();
  return /^-?\d{6,20}$/.test(v) ? v : null;
}

/**
 * The OWNER's own OpenClaw webchat session key (DEC8 G22 / decision D3: "money
 * stays owner-only"). Sources, first hit wins: `OPENCLAW_OWNER_SESSION_KEY`, a
 * dotenv `OPENCLAW_OWNER_SESSION_KEY`, then `<workspace>/.workforce-build-state.json`
 * → `ownerSessionKey` (the same field the morning report reads as the owner's
 * session lane). Null when unknown: money on webchat then fails closed — a
 * spending approval needs the owner's own window, never some other session.
 */
export function resolveOwnerSessionKey(): string | null {
  const fromEnv = (process.env.OPENCLAW_OWNER_SESSION_KEY ?? '').trim();
  if (fromEnv) return fromEnv;
  // An explicit workspace override is authoritative (and keeps tests off the live box).
  const override = (process.env.OPENCLAW_WORKSPACE_PATH || process.env.OPENCLAW_WORKSPACE_ROOT || '').trim();
  const file = override
    ? `${override.replace(/\/+$/, '')}/.workforce-build-state.json`
    : `${resolveWorkspaceBase().replace(/\/+$/, '')}/.workforce-build-state.json`;
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { ownerSessionKey?: unknown };
    const key = typeof state?.ownerSessionKey === 'string' ? state.ownerSessionKey.trim() : '';
    return key || null;
  } catch { return null; }
}


/**
 * AGENT-RELAYED OWNER DOOR. `ctx` must be the agent bearer (operator:api); the
 * authority comes from the verified chat message, not from the caller.
 */
export function decideApprovalFromChat(ctx: TenantContext, requestId: string, input: unknown): RequestResult {
  if (ctx.subject !== 'operator:api') return refuse(403, 'agent_token_required', 'chat decisions are relayed by the agent');
  const parsed = parseBody(input);
  if ('status' in parsed) return parsed;

  const row0 = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ? AND tenant_id = ?', [requestId, ctx.tenantId]);
  if (!row0) return refuse(404, 'request_not_found', 'No such approval request.');
  const mirrored = refuseMirroredRow(row0);
  if (mirrored) return mirrored;

  const money = row0.kind === 'paid_asset_budget';
  const gatewayVerified = (GATEWAY_CHANNELS as readonly string[]).includes(parsed.channel);
  let ownerChat: string | null = null;
  try { ownerChat = resolveOwnerChatId(); } catch { ownerChat = null; }
  // The request's own requester chat counts for every kind except money (the kept exception).
  const requesterChat = money ? null : requesterChatOf(row0);

  // Words, identity, time and verification class: verified from the gateway
  // record on Telegram / the OpenClaw chat, recorded consent on any other channel.
  let words: Words;
  let identity: string;
  let sentAtMs: number;
  let verification: string;
  if (!gatewayVerified) {
    // Money is never taken from a relay: a spending limit needs the verified chat or the page.
    if (money) {
      return refuse(403, 'paid_asset_needs_verified_chat',
        'A spending approval is only taken in the verified owner chat. Ask the owner to answer there, or to use the link.');
    }
    const text = (parsed.verbatimText || parsed.note).trim();
    if (!text) return refuse(400, 'missing_verbatim_text', "For a channel outside the gateway, verbatim_text carries the client's answer word for word");
    const at = parsed.receivedAt ? Date.parse(parsed.receivedAt) : NaN;
    sentAtMs = Number.isFinite(at) ? at : Date.now();
    words = { text, replyTo: null };
    identity = `${parsed.channel}:${parsed.conversationId}`;
    verification = RECORDED_CONSENT;
  } else {
    if (parsed.channel === 'telegram' && (money ? !ownerChat : !ownerChat && !requesterChat)) {
      return refuse(403, 'owner_not_registered', 'No owner chat is registered on this box, so a chat approval cannot be verified. Reply approve here and I will record it.');
    }
    const read = readMessage(parsed);
    if (!read.ok) return read.res;
    const msg = read.msg;
    if (parsed.channel === 'telegram') {
      // The owner chat, and also the chat the work was asked for. Money: owner chat only.
      const allowed = (money ? [ownerChat] : [ownerChat, requesterChat]).filter((x): x is string => !!x);
      if (!allowed.includes(msg.conversationId) || msg.senderId !== msg.conversationId) {
        return refuse(403, 'not_from_owner', money
          ? 'That message did not come from the registered owner chat.'
          : 'That message did not come from the owner chat or the chat this work was asked for.');
      }
    }
    // DEC8 G22 / D3: money is owner-only on the webchat lane too. A user-role
    // turn proves a person typed in SOME session; it does not prove the owner's
    // window. The session must be the owner's own, and with no owner session
    // known this fails closed — an unknown session never spends.
    if (money && parsed.channel === 'webchat' && parsed.conversationId !== (resolveOwnerSessionKey() ?? '\u0000')) {
      return refuse(403, 'paid_asset_needs_owner_session',
        'A spending approval is only taken in the owner\'s own chat. Ask the owner to answer there, or to use the link.');
    }
    if (msg.senderIsBot || (msg.botUserId && msg.senderId === msg.botUserId)) {
      return refuse(403, 'sender_is_bot', 'That message was written by the assistant, not by the owner.');
    }
    if (parsed.channel === 'webchat' && msg.senderId !== `webchat:${msg.conversationId}`) {
      return refuse(403, 'not_from_owner', 'That webchat entry is not a message the owner typed.');
    }
    words = { text: msg.text, replyTo: msg.replyTo };
    identity = `${parsed.channel}:${msg.conversationId}`;
    sentAtMs = msg.sentAtMs;
    verification = 'authenticated_platform_record';
  }

  // 4: inside the request window.
  const created = Date.parse(row0.created_at);
  const expires = Date.parse(row0.expires_at);
  // Telegram dates are whole seconds, so compare at second resolution.
  if (sentAtMs < Math.floor(created / 1000) * 1000) return refuse(403, 'message_before_request', 'That message was sent before this approval was asked for.');
  if (sentAtMs >= expires) return refuse(409, 'request_expired', 'This request had already expired when that message was sent.');
  if (sentAtMs > Date.now() + SKEW_MS) return refuse(403, 'message_in_future', 'That message is dated in the future.');

  // 5: the words.
  const said = interpretOwnerText(words.text, requestId, capAmountText(row0.cap_minor, row0.currency), row0.currency);
  if (said.meaning === 'unclear') {
    return refuse(409, 'text_not_a_decision', 'That message is not a clear yes or a clear change request. Ask the owner to reply "approve" or describe the changes.');
  }
  if (said.meaning !== parsed.decision) {
    return refuse(409, 'text_does_not_match_decision', `The owner's message reads as "${said.meaning}", not "${parsed.decision}".`);
  }

  const refSuffix = `:chat:${parsed.channel}:${parsed.conversationId}:${parsed.messageId}`;
  const ref = `${OWNER_REQUEST_REF_PREFIX}${requestId}${refSuffix}`;

  const result = transaction(() => {
    const row = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ? AND tenant_id = ?', [requestId, ctx.tenantId])!;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // One message answers one request.
    const used = queryOne<{ source_message_ref: string }>(
      'SELECT source_message_ref FROM launch_approvals WHERE tenant_id = ? AND source_message_ref LIKE ?',
      [ctx.tenantId, `${OWNER_REQUEST_REF_PREFIX}%${refSuffix}`],
    );
    if (used && used.source_message_ref !== ref) return refuse(409, 'message_already_used', 'That message already answered a different approval request.');

    // Idempotent repeat: same decision already recorded.
    if (row.status === 'approved' && parsed.decision === 'approve') {
      return { status: 200, payload: { ...toRequest(row, nowMs), approval_id: row.approval_id, replayed: true } };
    }
    if (row.status !== 'pending') return refuse(409, 'request_not_pending', `This request is already ${row.status}.`);
    if (Date.parse(row.expires_at) <= nowMs) return refuse(409, 'request_expired', 'This request has expired. Ask your assistant to send a new one.');

    // 6: bound to THIS request.
    const pendingIds = queryAll<{ request_id: string }>(
      `SELECT request_id FROM approval_requests WHERE tenant_id = ? AND status = 'pending' AND expires_at > ?`,
      [ctx.tenantId, nowIso],
    ).map((r) => r.request_id);
    const bound = bind(row, words, said.callbackFor, pendingIds);
    if (!bound.ok) return bound.res;

    const note = parsed.note || words.text.slice(0, 2000);
    if (parsed.decision === 'changes') {
      run(
        `UPDATE approval_requests SET status = 'changes_requested', decided_at = ?, decided_by = ?, decision_note = ?
          WHERE request_id = ? AND status = 'pending'`,
        [nowIso, identity, note, requestId],
      );
    } else {
      const approvalId = randomUUID();
      const digest = PLAN_HASH_RE.exec(row.plan_sha256)![1].toLowerCase();
      // The binding rides in `scope`; the verification class and the helper's
      // audit fields (verbatim words, sender, time) ride beside it, so the
      // record itself says HOW the owner said yes.
      const record = JSON.stringify({
        location_id: row.location_id, action: row.action, object_key: row.object_key,
        verification_class: verification,
        ...(parsed.verbatimText ? { verbatim_text: parsed.verbatimText } : {}),
        ...(parsed.senderRef ? { sender_ref: parsed.senderRef } : {}),
        received_at: parsed.receivedAt || nowIso,
      });
      // A relayed record is the agent's text throughout; none of it may act as the owner's approval words.
      const scope = gatewayVerified ? record : unsplittable(record);
      run(
        `INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind, plan_hash, scope,
           cap_minor, currency, expires_at, revoked, source_message_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [approvalId, ctx.tenantId, identity, row.kind, `sha256:${digest}`, scope, row.cap_minor ?? null, row.currency ?? null,
          approvalExpiry(row, nowMs), ref, nowIso],
      );
      run(
        `UPDATE approval_requests SET status = 'approved', decided_at = ?, decided_by = ?, decision_note = ?, approval_id = ?
          WHERE request_id = ? AND status = 'pending'`,
        [nowIso, identity, note, approvalId, requestId],
      );
    }
    const updated = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ?', [requestId])!;
    return { status: 200, payload: { ...toRequest(updated, nowMs) } };
  });
  // WS15 item 4: one record, cleared everywhere. The decision above is committed;
  // now the fan-out rows for this item go, and every OTHER address that had it
  // gets ONE short "handled" line. Never back to the address that answered.
  if (result.status === 200) {
    try {
      // The fan-out's addresses are BARE (chat id / session key), not 'channel:id'.
      announceHandledElsewhere(requestId, shortCodeOf(requestId), null, parsed.conversationId);
    } catch { /* best-effort; the decision above stands */ }
  }
  return result;
}
