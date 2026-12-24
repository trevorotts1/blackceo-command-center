/**
 * E7 — one "waiting on you" list.
 *
 * A READ-ONLY union of everything that needs the owner, drawn from stores that
 * already exist. No new table, no writer, no sender. Seven sources:
 *   1. pending approvals        approval_requests (pending, unexpired)
 *   2. open questions           owner_questions (unanswered, not stale)
 *   3. campaigns awaiting yes   campaigns (status 'review')
 *   4. social posts parked/failed   publish_queue ('awaiting_approval','failed')
 *   5. launch stages blocked    launch_runs (blocked_stage set)
 *   6. owner-blocked cards      tasks ('blocked', block_audience 'OWNER', no
 *                               open question — source 2 already lists those)
 *   7. funnel alerts            open alerts only the owner can clear
 *
 * Every row: code, title, E1's four-part text, actions, link. Reading writes
 * nothing and never counts as a reminder.
 */
import { queryAll } from '@/lib/db';
import { currentAlerts, type Dict } from '@/components/funnel-runs/records';
import { listApprovalRequests, loadApprovalRequest, planAnswersLines } from '@/lib/approval-requests';
import { cardApprovalId, FUNNEL_CAMPAIGN_SOURCE } from '@/lib/funnel-board';
import type { FunnelAlert } from '@/lib/funnel-runs';
import { funnelOpenPath } from '@/lib/funnel-surfaces';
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
    { happened: ['A plan is waiting for your yes.', ...planAnswersLines(a.plan_answers)].join('\n'),
      why: 'Nothing is sent or paid until you answer.',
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
 * card is unblocked: the query reads status, never a copy. Funnel cards are left
 * out here: funnelCardRows() lists them.
 */
function blockedCardRows(): AttentionRow[] {
  let items: Array<{ id: string; title: string; block_needs: string | null; updated_at: string | null }>;
  try {
    items = queryAll(`SELECT t.id, t.title, t.block_needs, t.updated_at
      FROM tasks t
      WHERE t.status = 'blocked' AND t.archived_at IS NULL
        AND t.block_audience = 'OWNER' AND t.source IS NOT ?
        AND NOT EXISTS (SELECT 1 FROM owner_questions q WHERE q.task_id = t.id AND q.answered_at IS NULL)
      ORDER BY t.updated_at ASC LIMIT 50`, [FUNNEL_CAMPAIGN_SOURCE]);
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
 * 6, for funnel cards. One wait blocks the stage card and the campaign's main card,
 * and a wait on an approval is already source 1, so each wait is listed once: never
 * the main card, and never a stage whose approval is listed or has been answered.
 * Scoped by company: two clients can hold the same run id.
 */
function funnelCardRows(scope: AttentionScope, listed: ReadonlySet<string>): AttentionRow[] {
  let items: Array<{ id: string; title: string; run_id: string | null; updated_at: string | null }>;
  try {
    items = queryAll<{ id: string; title: string; run_id: string | null; updated_at: string | null }>(
      `SELECT t.id, t.title, r.run_id, t.updated_at
         FROM tasks t JOIN campaigns c ON c.id = t.campaign_id
         LEFT JOIN funnel_runs r ON r.company_id = c.company_id
          AND c.id IN ('ufa-' || r.run_id, 'ufa-' || r.company_id || ':' || r.run_id)
        WHERE t.source = ? AND c.company_id = ? AND t.stage_slug <> 'main'
          AND t.status = 'blocked' AND t.archived_at IS NULL AND t.block_audience = 'OWNER'
          AND NOT EXISTS (SELECT 1 FROM owner_questions q WHERE q.task_id = t.id AND q.answered_at IS NULL)
        ORDER BY t.updated_at ASC LIMIT 50`,
      [FUNNEL_CAMPAIGN_SOURCE, scope.companyId],
    ).filter((t) => {
      const approvalId = cardApprovalId(t.id);
      if (!approvalId) return true;
      const status = loadApprovalRequest(scope.tenantId, approvalId)?.status;
      return !listed.has(approvalId) && status !== 'approved' && status !== 'changes_requested';
    });
  } catch { return []; }
  return items.map((t) => {
    const link = t.run_id ? funnelOpenPath(t.run_id) : `/tasks/all?task=${encodeURIComponent(t.id)}`;
    return rowOf('blocked', `blocked:${t.id}`, derivedCode('F', t.id), plainTitle(`Campaign: ${t.title}`, 'A campaign card'),
      { happened: 'One part of your campaign is paused.', why: 'The work stays paused until you answer.',
        best: { text: 'Open the campaign and see what it needs', button: 'Open' } },
      [{ label: 'Open the campaign', href: link }], link, t.updated_at);
  });
}

/** The alerts only the owner can clear, by joining the account again. The engine works on every other kind. */
const OWNER_ALERTS: Record<string, string> = {
  ad_account_disconnected: 'Your ad account is not connected.',
  integration_disconnected: 'A tool your campaign needs is not connected.',
};

/**
 * 7. open funnel alerts that need the owner, once for each. They ride as
 * 'campaign' rows, so every page that names a source already has a word for them.
 */
function funnelAlertRows(companyId: string): AttentionRow[] {
  const runs = new Map<string, { projected: FunnelAlert[]; events: Dict[] }>();
  const of = (runId: string) => {
    if (!runs.has(runId)) runs.set(runId, { projected: [], events: [] });
    return runs.get(runId)!;
  };
  try {
    for (const row of queryAll<FunnelAlert & { run_id: string }>(
      'SELECT run_id, alert_kind, page_key, state, repeat_key, first_seen_at, last_seen_at, line FROM funnel_incidents WHERE company_id = ?',
      [companyId],
    )) of(row.run_id).projected.push(row);
    for (const row of queryAll<{ run_id: string; payload_json: string }>(
      `SELECT run_id, payload_json FROM funnel_events WHERE company_id = ? AND event_type = 'alert' ORDER BY seq ASC`,
      [companyId],
    )) of(row.run_id).events.push(JSON.parse(row.payload_json) as Dict);
  } catch { return []; }
  return Array.from(runs).flatMap(([runId, { projected, events }]) => currentAlerts(projected, events)
    .filter((alert) => alert.state === 'open' && OWNER_ALERTS[alert.alert_kind])
    .map((alert) => {
      const id = `alert:${runId}:${alert.repeat_key}`;
      const link = funnelOpenPath(runId);
      return rowOf('campaign', `campaign:${id}`, derivedCode('A', id), plainTitle(alert.line, 'A campaign alert'),
        { happened: OWNER_ALERTS[alert.alert_kind], why: 'Part of your campaign waits until it is back.',
          best: { text: 'Open the campaign and see the alert', button: 'Open' } },
        [{ label: 'Open the campaign', href: link }], link, alert.first_seen_at);
    }));
}

/**
 * The one list. Pure read; never writes. A source whose table is missing on an
 * older box contributes nothing rather than failing the whole list.
 */
export function listAttention(scope: AttentionScope): AttentionList {
  const approvals = approvalRows(scope.tenantId);
  const listed = new Set(approvals.map((row) => row.key.slice('approval:'.length)));
  const items = [
    ...approvals,
    ...questionRows(),
    ...campaignRows(scope.companyId),
    ...socialRows(scope.companyId),
    ...launchRows(scope.sharedHost),
    ...blockedCardRows(),
    ...funnelCardRows(scope, listed),
    ...funnelAlertRows(scope.companyId),
  ];
  return { count: items.length, items };
}

/** The header badge's number: the length of the same list. */
export function countAttention(scope: AttentionScope): number {
  return listAttention(scope).count;
}
