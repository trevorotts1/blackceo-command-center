/**
 * E7 — one "waiting on you" list.
 *
 * A READ-ONLY union of everything that needs the owner, drawn from stores that
 * already exist. No new table, no writer, no sender. Six sources:
 *   1. pending approvals        approval_requests (pending, unexpired)
 *   2. open questions           owner_questions (unanswered, not stale)
 *   3. campaigns awaiting yes   campaigns (status 'review')
 *   4. social posts parked/failed   publish_queue ('awaiting_approval','failed')
 *   5. launch stages blocked    launch_runs (blocked_stage set)
 *   6. owner-blocked cards      tasks ('blocked', block_audience 'OWNER', no
 *                               open question — source 2 already lists those)
 *
 * Every row: code, title, E1's four-part text, actions, link. Reading writes
 * nothing and never counts as a reminder.
 */
import { queryAll } from '@/lib/db';
import { listApprovalRequests } from '@/lib/approval-requests';
import { listOpenOwnerQuestions } from '@/lib/owner-questions';
import { buildPlainMessage, checkPlainMessage, type PlainChoice } from '@/lib/plain-message';

export type AttentionSource = 'approval' | 'question' | 'campaign' | 'social' | 'launch' | 'blocked';

export interface AttentionAction { label: string; href: string }

export interface AttentionRow {
  /** Stable identity: `${source}:${id}`. */
  key: string;
  source: AttentionSource;
  /** The code the owner can say back. */
  code: string;
  title: string;
  /** E1's four-part text: what happened, why, best step, choices, code. */
  text: string;
  /** E1's checker verdict (never throws). */
  plain_ok: boolean;
  plain_problems: string[];
  actions: AttentionAction[];
  link: string;
  since: string | null;
}

export interface AttentionList { count: number; items: AttentionRow[] }

export interface AttentionScope {
  tenantId: string;
  companyId: string;
  /** Shared boxes serve several tenants; launch rows carry no owner, so they are hidden there. */
  sharedHost: boolean;
}

/** FNV-1a over the id — items with no natural code still get one. */
function derivedCode(prefix: string, id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `${prefix}-${h.toString(16).toUpperCase().padStart(8, '0').slice(0, 6)}`;
}

const URL = /https?:\/\/\S+/gi;
const PATHY = /(?:^|\s)~?\/[^\s]+|\b[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|py|sh|sql|db|ya?ml|env|log|pdf|png|jpe?g|csv)\b/gi;
const SNAKE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;

/** Client-safe title: machine tokens, paths and links removed; ten words at most. */
export function plainTitle(raw: string, fallback: string): string {
  const cleaned = String(raw ?? '').replace(URL, ' ').replace(PATHY, ' ').replace(SNAKE, ' ')
    .replace(/[`$<>]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = cleaned.split(' ').slice(0, 10).join(' ').replace(/[.\s]+$/, '');
  return words || fallback;
}

function rowOf(
  source: AttentionSource,
  key: string,
  code: string,
  title: string,
  parts: { happened: string; why: string; best: PlainChoice; others?: PlainChoice[] },
  actions: AttentionAction[],
  link: string,
  since: string | null,
): AttentionRow {
  const text = buildPlainMessage({ ...parts, code });
  const checked = checkPlainMessage(text);
  return { key, source, code, title, text, plain_ok: checked.ok, plain_problems: checked.problems, actions, link, since };
}

/** 1. pending approvals (the store already reports lapsed ones as expired). */
function approvalRows(tenantId: string): AttentionRow[] {
  let items;
  try { items = listApprovalRequests(tenantId, 'pending', 100); } catch { return []; }
  return items.map((a) => rowOf('approval', `approval:${a.request_id}`, a.short_code,
    plainTitle(a.title, 'An approval'),
    { happened: 'A plan is waiting for your yes.', why: 'Nothing is sent or paid until you answer.',
      best: { text: 'Go ahead', button: 'Approve' }, others: [{ text: 'Ask for changes', button: 'Request changes' }] },
    [{ label: 'Approve or ask for changes', href: a.path }], a.path, a.created_at));
}

/** 2. open questions (E3's store; E5 notices and Skill 75 card asks land here too). */
function questionRows(): AttentionRow[] {
  let items;
  try { items = listOpenOwnerQuestions(); } catch { return []; }
  return items.map((q) => rowOf('question', `question:${q.id}`, q.short_code,
    plainTitle(q.task_title || q.question, 'A question'),
    { happened: 'One card is waiting for your answer.', why: 'The work on that card is on hold until you answer.',
      best: { text: 'Open the card and answer', button: 'Answer' } },
    [{ label: 'Answer it', href: '/tasks/all' }], '/tasks/all', q.asked_at));
}

/** 3. campaigns awaiting the owner's yes. company_id is a LAZY column; a read must not run DDL. */
function campaignRows(companyId: string): AttentionRow[] {
  let items: Array<{ id: string; name: string; updated_at: string | null }>;
  try {
    const scoped = queryAll<{ name: string }>('PRAGMA table_info(campaigns)').some((c) => c.name === 'company_id');
    items = scoped
      ? queryAll(`SELECT id, name, updated_at FROM campaigns WHERE status = 'review' AND (company_id IS NULL OR company_id = ?) ORDER BY updated_at DESC LIMIT 50`, [companyId])
      : queryAll(`SELECT id, name, updated_at FROM campaigns WHERE status = 'review' ORDER BY updated_at DESC LIMIT 50`);
  } catch { return []; }
  return items.map((c) => {
    const link = `/campaigns/${encodeURIComponent(c.id)}`;
    return rowOf('campaign', `campaign:${c.id}`, derivedCode('C', c.id), plainTitle(c.name, 'A campaign'),
      { happened: 'A campaign is ready for your yes.', why: 'Nothing goes out until you approve the plan.',
        best: { text: 'Open it and approve', button: 'Open' } },
      [{ label: 'Open the campaign', href: link }], link, c.updated_at);
  });
}

/** 4. social posts parked for approval or failed to publish. */
function socialRows(companyId: string): AttentionRow[] {
  let items: Array<{ id: string; topic: string; status: string; campaign_id: string | null; updated_at: string | null }>;
  try {
    items = queryAll(`SELECT id, topic, status, campaign_id, updated_at FROM publish_queue
      WHERE status IN ('awaiting_approval', 'failed') AND company_id = ?
      ORDER BY updated_at DESC LIMIT 50`, [companyId]);
  } catch { return []; }
  return items.map((p) => {
    const parked = p.status === 'awaiting_approval';
    const link = p.campaign_id ? `/campaigns/${encodeURIComponent(p.campaign_id)}` : '/approvals';
    return rowOf('social', `social:${p.id}`, derivedCode('S', p.id), plainTitle(p.topic, 'A social post'),
      parked
        ? { happened: 'One social post is waiting for your yes.', why: 'Nothing is posted until you answer.',
            best: { text: 'Open the plan and approve', button: 'Open' } }
        : { happened: 'One social post did not go out.', why: 'The post is still here, so it can go out later.',
            best: { text: 'Open it to try again', button: 'Open' } },
      [{ label: parked ? 'Open the plan' : 'Open the post', href: link }], link, p.updated_at);
  });
}

/** 5. launch stages blocked (hidden on a shared box: launch rows carry no owner). */
function launchRows(sharedHost: boolean): AttentionRow[] {
  if (sharedHost) return [];
  let items: Array<{ run_id: string; launch_id: string | null; ability_slug: string; blocked_stage: string | null; last_event_at: string | null }>;
  try {
    items = queryAll(`SELECT run_id, launch_id, ability_slug, blocked_stage, last_event_at FROM launch_runs
      WHERE blocked_stage IS NOT NULL AND blocked_stage <> '' AND overall <> 'complete'
      ORDER BY COALESCE(last_event_at, created_at) DESC LIMIT 50`);
  } catch { return []; }
  return items.map((r) => {
    const link = `/launch/${encodeURIComponent(r.launch_id || r.run_id)}`;
    return rowOf('launch', `launch:${r.run_id}`, derivedCode('L', r.run_id),
      plainTitle(`${r.ability_slug} ${r.blocked_stage ?? ''}`.trim(), 'A launch step'),
      { happened: 'One launch step is stuck and needs a decision.', why: 'The rest of the launch is built and waits for it.',
        best: { text: 'Open the launch and see the step', button: 'Open' } },
      [{ label: 'Open the launch', href: link }], link, r.last_event_at);
  });
}

/**
 * 6. owner-blocked cards with no open question. Source 2 lists cards that ask
 * a question; this lists the ones that wait on the owner with nothing to
 * answer — the fan-out's own population (trust-engine.ts), same `T-<id>` code
 * so a reply matches the message the owner already received. Clears when the
 * card is unblocked: the query reads status, never a copy.
 */
function blockedCardRows(): AttentionRow[] {
  let items: Array<{ id: string; title: string; block_needs: string | null; updated_at: string | null }>;
  try {
    items = queryAll(`SELECT t.id, t.title, t.block_needs, t.updated_at
      FROM tasks t
      WHERE t.status = 'blocked' AND t.archived_at IS NULL
        AND t.block_audience = 'OWNER'
        AND NOT EXISTS (SELECT 1 FROM owner_questions q WHERE q.task_id = t.id AND q.answered_at IS NULL)
      ORDER BY t.updated_at ASC LIMIT 50`);
  } catch { return []; }
  return items.map((t) => {
    const link = `/tasks/all?task=${encodeURIComponent(t.id)}`;
    return rowOf('blocked', `blocked:${t.id}`, `T-${t.id.slice(0, 6).toUpperCase()}`,
      plainTitle(t.title, 'A paused card'),
      { happened: 'One card is paused waiting on you.', why: 'The work stays paused until you answer.',
        best: { text: 'Open the card and resume it', button: 'Open' } },
      [{ label: 'Open the card', href: link }], link, t.updated_at);
  });
}

/**
 * The one list. Pure read; never writes. A source whose table is missing on an
 * older box contributes nothing rather than failing the whole list.
 */
export function listAttention(scope: AttentionScope): AttentionList {
  const items = [
    ...approvalRows(scope.tenantId),
    ...questionRows(),
    ...campaignRows(scope.companyId),
    ...socialRows(scope.companyId),
    ...launchRows(scope.sharedHost),
    ...blockedCardRows(),
  ];
  return { count: items.length, items };
}

/** The header badge's number: the length of the same list. */
export function countAttention(scope: AttentionScope): number {
  return listAttention(scope).count;
}
