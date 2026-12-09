/**
 * owner-question-chat.ts — the client's chat answer, relayed by the agent.
 *
 * Same rule as chat-approvals.ts: the agent (MC_API_TOKEN bearer) relays, but
 * Command Center never takes the agent's word for it. It re-reads the client's
 * message from the gateway's own inbound record and applies the answer only
 * when the message exists, came from a chat allowed to talk to this box (the
 * owner's chat, the card's own requester chat, or any chat the gateway's own
 * allowlist names — a team member answering is still the client's answer), was
 * written by a person and not a bot, was sent after the question was asked, and
 * is bound to THIS question (carries its ref code, replies to the push, or is
 * the only open question).
 *
 * ANY CHANNEL. Telegram and the OpenClaw chat keep that check. An answer from
 * any other channel (SMS, WhatsApp, ...) cannot be re-read on this box, so it
 * is applied as recorded consent: the client's own words, relayed with the real
 * message reference. Questions never carry money, so nothing here can spend.
 *
 * The words applied are the VERIFIED message's, never the agent's paraphrase.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TenantContext } from '@/lib/auth/tenant-context';
import { queryAll, queryOne } from '@/lib/db';
import { isTestEnvironment, resolveOwnerChatId } from '@/lib/notify';
import { readTelegramInbound, readWebchatInbound, type InboundMessage, type ReadResult } from '@/lib/gateway-inbound';
import { announceHandledElsewhere } from '@/lib/jobs/trust-engine';
import {
  answerOwnerQuestion,
  getOwnerQuestion,
  OwnerQuestionError,
  stripQuestionCode,
  type OwnerQuestionRow,
} from '@/lib/owner-questions';

export interface ChatAnswerResult { status: number; payload: Record<string, unknown> }
export interface ChatAnswerDeps {
  readTelegram?: (chatId: string, messageId: string) => ReadResult;
  readWebchat?: (sessionId: string, messageId: string) => ReadResult;
  ownerChatId?: () => string | null;
  now?: () => number;
  /** Test seam: where the "handled elsewhere" lines go (default: the real fan-out send). */
  announceSend?: (target: { channel: string; address: string }, message: string) => boolean;
}

const SKEW_MS = 120_000;
const refuse = (status: number, error: string, detail: string): ChatAnswerResult => ({ status, payload: { error, detail, hint: detail } });

/** Channels whose inbound record Command Center can read itself. */
const GATEWAY_CHANNELS = new Set(['telegram', 'webchat']);
/** Any lowercase channel slug, the helper's own rule. */
const CHANNEL_RE = /^[a-z0-9_-]{1,32}$/;

/**
 * Every chat the gateway itself lets talk to this box: the Telegram allowlist
 * (`channels.telegram.allowFrom`, the onboarding source the install scripts
 * read). A team member in an allowed chat may answer; the list is empty when the
 * config cannot be read, so nothing outside the owner/requester chats counts.
 */
function gatewayAllowedChats(): Set<string> {
  const dir = process.env.OPENCLAW_STATE_DIR?.trim();
  // Same SAFETY-02 rule as notify.resolveWorkspaceBase: a test may not read the
  // live box's config unless it points at its own with OPENCLAW_STATE_DIR.
  if (!dir && isTestEnvironment()) return new Set();
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const root = dir ?? path.join(home, '.openclaw');
  const candidates = [path.join(root, 'openclaw.json'), path.join(root, '..', 'openclaw.json')];
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
      const list = cfg?.channels?.telegram?.allowFrom;
      const entries = Array.isArray(list) ? list : list != null ? [list] : [];
      return new Set(entries.map((v: unknown) => String(v ?? '').trim().replace(/^telegram:/, '')).filter(Boolean));
    } catch { /* try the next location */ }
  }
  return new Set();
}

const hasCode = (text: string, code: string): boolean =>
  new RegExp(`(?<![0-9A-Fa-f])${code}(?![0-9A-Fa-f])`, 'i').test(text);

function publicQuestion(q: OwnerQuestionRow) {
  return {
    id: q.id, task_id: q.task_id, kind: q.kind, short_code: q.short_code, question: q.question,
    recommendation: q.recommendation, asked_at: q.asked_at, pushed_at: q.pushed_at,
    answered_at: q.answered_at, answer: q.answer, answer_source: q.answer_source,
  };
}

export async function applyOwnerChatAnswer(
  ctx: TenantContext,
  idOrCode: string,
  input: unknown,
  deps: ChatAnswerDeps = {},
): Promise<ChatAnswerResult> {
  if (ctx.subject !== 'operator:api') return refuse(403, 'agent_token_required', 'chat answers are relayed by the agent');
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return refuse(400, 'invalid_body', 'send a JSON object');
  const b = input as Record<string, unknown>;
  if (typeof b.answer !== 'string' || !b.answer.trim() || b.answer.length > 4000) return refuse(400, 'invalid_answer', 'answer is a non-empty string up to 4000 characters');
  const channel = typeof b.channel === 'string' ? b.channel.trim().toLowerCase() : '';
  if (!CHANNEL_RE.test(channel)) return refuse(400, 'invalid_channel', 'channel is a short lowercase name such as telegram, webchat, sms, whatsapp');
  const ref = typeof b.source_message_ref === 'string' ? b.source_message_ref.trim() : '';
  const first = ref.indexOf(':');
  const last = ref.lastIndexOf(':');
  if (first < 1 || last <= first || ref.slice(0, first) !== channel) {
    return refuse(400, 'invalid_source_message_ref', `expected "${channel}:<chat_or_session_id>:<message_id>"`);
  }
  const conversationId = ref.slice(first + 1, last);
  const messageId = ref.slice(last + 1);

  let q: OwnerQuestionRow | undefined;
  try { q = getOwnerQuestion(idOrCode); } catch { q = undefined; }
  if (!q) return refuse(404, 'question_not_found', 'No such question.');
  if (q.answered_at) {
    if (q.source_message_ref === ref) return { status: 200, payload: { success: true, applied: q.kind, replayed: true, question: publicQuestion(q) } };
    return refuse(409, 'already_answered', 'This question was already answered.');
  }

  // Who may answer. The owner chat, the card's own requester chat, and (decision
  // D3) every chat the gateway itself lets talk to this box — a team member who
  // is already allowed to talk to the box counts. The last group is only known
  // on a gateway channel; on any other channel the relayed words stand alone.
  let ownerChat: string | null = null;
  try { ownerChat = (deps.ownerChatId ?? resolveOwnerChatId)(); } catch { ownerChat = null; }
  const gatewayChannel = GATEWAY_CHANNELS.has(channel);
  let words: { text: string; replyTo: { senderIsBot: boolean; text: string } | null };
  let sentAtMs: number;

  if (!gatewayChannel) {
    // Any other channel: recorded consent. The client's own words travel in
    // `answer`; nothing on this box can re-read an SMS or a WhatsApp message.
    words = { text: b.answer.trim().slice(0, 4000), replyTo: null };
    sentAtMs = Date.now();
  } else {
    const task = queryOne<{ requester_chat_id: string | null }>('SELECT requester_chat_id FROM tasks WHERE id = ?', [q.task_id]);
    const allowedChats = new Set([ownerChat, task?.requester_chat_id].filter((x): x is string => !!x));
    // D3: on a gateway channel a team member in any chat the gateway itself
    // allows may answer a question too (never a bot — checked below).
    for (const c of gatewayAllowedChats()) allowedChats.add(c);
    if (channel === 'telegram' && allowedChats.size === 0) {
      return refuse(422, 'owner_not_registered', 'No owner chat is registered on this box, so a chat answer cannot be verified. Reply here and I will record it.');
    }

    const read = channel === 'telegram'
      ? (deps.readTelegram ?? readTelegramInbound)(conversationId, messageId)
      : (deps.readWebchat ?? readWebchatInbound)(conversationId, messageId);
    if (!read.ok) {
      const why = {
        store_unavailable: 'Command Center could not read the chat record to confirm the message, so nothing was applied. Reply here and I will record it.',
        message_not_found: 'Command Center could not find that message in the chat record, so nothing was applied.',
        malformed: 'That message reference is not valid.',
      } as const;
      return refuse(422, read.reason === 'malformed' ? 'invalid_source_message_ref' : 'message_unverified', why[read.reason]);
    }
    const msg: InboundMessage = read.message;

    if (channel === 'telegram' && (!allowedChats.has(msg.conversationId) || msg.senderId !== msg.conversationId)) {
      return refuse(422, 'not_from_owner', 'That message did not come from a chat allowed to talk to this box.');
    }
    if (msg.senderIsBot || (msg.botUserId && msg.senderId === msg.botUserId)) {
      return refuse(422, 'sender_is_bot', 'That message was written by the assistant, not by the owner.');
    }
    if (channel === 'webchat' && msg.senderId !== `webchat:${msg.conversationId}`) {
      return refuse(422, 'not_from_owner', 'That webchat entry is not a message the owner typed.');
    }
    words = { text: msg.text, replyTo: msg.replyTo };
    sentAtMs = msg.sentAtMs;
  }

  const asked = Date.parse(q.asked_at);
  if (Number.isFinite(asked) && sentAtMs < Math.floor(asked / 1000) * 1000) {
    return refuse(422, 'message_before_question', 'That message was sent before this question was asked.');
  }
  if (sentAtMs > (deps.now?.() ?? Date.now()) + SKEW_MS) return refuse(422, 'message_in_future', 'That message is dated in the future.');

  // Bound to THIS question.
  let bound = hasCode(words.text, q.short_code)
    || (!!words.replyTo && words.replyTo.senderIsBot && hasCode(words.replyTo.text, q.short_code));
  if (!bound) {
    const quotedOther = words.replyTo?.senderIsBot && /\bref\s+Q-[0-9A-F]{6}\b/i.test(words.replyTo.text);
    if (quotedOther) return refuse(422, 'message_for_other_question', 'That reply answers a different question.');
    const open = queryAll<{ id: string }>('SELECT id FROM owner_questions WHERE answered_at IS NULL');
    bound = open.length === 1 && open[0].id === q.id;
  }
  if (!bound) {
    return refuse(422, 'ambiguous_question', `Several questions are waiting. Reply directly to the question, or include its code ${q.short_code}.`);
  }

  // The VERIFIED words only: an empty or code-only message never falls back to the agent's paraphrase.
  if (!stripQuestionCode(words.text)) {
    return refuse(422, 'empty_message', 'That message has no answer in it. Reply with YES or with what you want.');
  }
  const text = words.text;
  try {
    const r = await answerOwnerQuestion({ id: q.id, answer: text, source: 'chat', sourceMessageRef: ref });
    // WS15 item 4: the answer clears the record and tells every OTHER address, once.
    if (!r.replayed) {
      try {
        announceHandledElsewhere(q.id, q.short_code, q.task_id, conversationId,
          deps.announceSend ? { send: deps.announceSend as never } : {});
      } catch { /* best-effort; the answer above stands */ }
    }
    return { status: 200, payload: { success: true, applied: r.applied, replayed: r.replayed, question: publicQuestion(r.row) } };
  } catch (err) {
    if (err instanceof OwnerQuestionError) {
      if (err.code === 'already_answered' || err.code === 'message_already_used' || err.code === 'question_no_longer_open') return refuse(409, err.code, err.message);
      if (err.code === 'not_found') return refuse(404, 'question_not_found', err.message);
      return refuse(422, err.code, err.message);
    }
    throw err;
  }
}
