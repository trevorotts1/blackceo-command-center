/**
 * funnel-board.ts (K01): the one writer of Ultimate Funnel campaign cards.
 *
 * The campaign engine decides everything; this module only turns one stored
 * step event into card moves. F52's events route calls applyStepEvent() once
 * for each newly stored event and reads the cards with listFunnelCards().
 *
 *   stage_state        status        what the card says
 *   working            in_progress   the step's line and the door it came from
 *   checking           testing       same; `testing` shows in the Review / QC lane.
 *                                    `review` is refused without a registered
 *                                    result, and a stage being checked has none yet.
 *   waiting_on_owner   blocked       "we need something from you", audience OWNER
 *   failed             blocked       "our side", audience SYSTEM; OWNER when the
 *                                    event names an approval
 *   done               done          the result is registered first; without a
 *                                    reachable one the card stays In Progress
 *   cancelled          (archived)    open cards only; finished cards stay
 *
 * This file sends nothing itself and only broadcasts task_created/task_updated.
 * Two outer paths exclude funnel cards by source so they never message the
 * owner about one: the owner fan-out in jobs/trust-engine.ts (a blocked card)
 * and the done notice inside transition().
 */
import { realpathSync } from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { queryAll, queryOne, run, transaction } from '@/lib/db';
import { broadcast } from '@/lib/events';
import { ensureCampaignCompanyColumn } from '@/lib/campaigns';
import { resolveWorkspaceId } from '@/lib/company-scope';
import { adoptLinkedCards } from '@/lib/funnel-board-adopt';
import {
  bundleReverifyEnabled,
  isBundleDeliverablePath,
  verifyPresentationBundleDeliverable,
} from '@/lib/completion-evidence';
import { LEGAL_TRANSITIONS, fileStats, registerDeliverable, transition } from '@/lib/task-lifecycle';
import type { Task } from '@/lib/types';
import funnelDoors from '@/funnel-doors.json';

export const FUNNEL_CAMPAIGN_SOURCE = 'funnel-campaign';

/** Stage cards in board order, with the department board each one prefers. */
const STAGES = [
  { key: 'plan', title: 'Plan', department: 'marketing' },
  { key: 'ads', title: 'Ads', department: 'paid-advertisement' },
  { key: 'pictures', title: 'Pictures', department: 'graphics' },
  { key: 'pages', title: 'Pages', department: 'funnels' },
  { key: 'follow-up', title: 'Follow-up and tracking', department: 'crm' },
] as const;
const MAIN = { key: 'main', title: '', department: 'marketing' } as const;

const STAGE_STATES = ['working', 'checking', 'waiting_on_owner', 'failed', 'done', 'cancelled'];

/** Door name to the words a card shows. */
const DOORS: Record<string, string> = funnelDoors;

/** The frozen contract's two shapes for result_ref. */
const HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?$/;
const WORKSPACE_PATH = /^(?![/~])(?!(.*\/)?\.\.(\/|$))[^\\:\r\n]{1,400}$/;

/** The step event fields this module reads; every other field is ignored. */
export interface FunnelStepEvent {
  event_type?: string;
  event_id?: string;
  run_id?: string;
  client_id?: string;
  workspace_id?: string;
  line?: string;
  stage?: string | null;
  stage_state?: string | null;
  approval_id?: string | null;
  result_ref?: string | null;
  origin?: { door?: string } | null;
  [key: string]: unknown;
}

export interface FunnelBoardResult {
  applied: boolean;
  reason?: 'disabled' | 'invalid' | 'no_stage' | 'replay' | 'cancelled';
  campaignId?: string;
}

export type FunnelCard = Task & { campaign_id: string; stage_slug: string; company_id: string };

type Columns = Record<string, string | null>;
type Card = { id: string; status: Task['status']; archived_at: string | null };

const UNBLOCKED: Columns = {
  block_reason: null,
  block_needs: null,
  block_audience: null,
  block_gaps: null,
  blocked_reason: null,
  blocked_on_human: null,
  ask: null,
};

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

// ── Where the cards live ────────────────────────────────────────────────────

/**
 * The campaign row is `ufa-<run id>`. campaigns.id is unique for the whole box,
 * so when another company already holds that id this company's row carries its
 * company id as well.
 */
function campaignIdFor(companyId: string, runId: string): string {
  const own = `ufa-${companyId}:${runId}`;
  if (queryOne('SELECT id FROM campaigns WHERE id = ?', [own])) return own;
  const plain = `ufa-${runId}`;
  const holder = queryOne<{ company_id: string | null }>('SELECT company_id FROM campaigns WHERE id = ?', [plain]);
  return !holder || holder.company_id === companyId ? plain : own;
}

function workspaceCompany(workspaceId: string): string | null {
  const row = queryOne<{ company_id: string | null }>('SELECT company_id FROM workspaces WHERE id = ?', [workspaceId]);
  return row?.company_id || null;
}

/** The department's board, else Marketing, else General; never another company's. */
function boardFor(companyId: string, department: string, eventWorkspaceId: string): { workspaceId: string | null; department: string } {
  for (const dept of [department, 'marketing', 'general-task']) {
    const found = resolveWorkspaceId(dept, undefined, companyId);
    if (found.resolvedBy === `department_slug:${dept}`) return { workspaceId: found.workspaceId, department: dept };
  }
  const general = resolveWorkspaceId('general-task', undefined, companyId).workspaceId;
  if (general && workspaceCompany(general) === companyId) return { workspaceId: general, department: 'general-task' };
  const own = eventWorkspaceId && workspaceCompany(eventWorkspaceId) === companyId;
  return { workspaceId: own ? eventWorkspaceId : null, department };
}

function describe(runId: string, key: string, line: string, door?: string): string {
  const from = door && DOORS[door] ? [`Run from: ${DOORS[door]}`] : [];
  return [`[${FUNNEL_CAMPAIGN_SOURCE}] run=${runId} stage=${key}`, line, ...from].join('\n');
}

// ── Card writes ─────────────────────────────────────────────────────────────

const readCard = (id: string) => queryOne<Card>('SELECT id, status, archived_at FROM tasks WHERE id = ?', [id]);

function broadcastCard(type: 'task_created' | 'task_updated', id: string): void {
  const row = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [id]);
  if (row) broadcast({ type, payload: row });
}

/** One line in the card's history. */
function note(cardId: string, message: string, metadata: object | null, now: string): void {
  run(
    `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
     VALUES (?, ?, NULL, 'comment', ?, ?, ?)`,
    [uuidv4(), cardId, message, metadata ? JSON.stringify(metadata) : null, now],
  );
}

/** Shortest legal route between two statuses, start excluded. */
function legalRoute(from: Task['status'], to: Task['status']): Task['status'][] {
  const routes: Task['status'][][] = [[from]];
  const seen = new Set<string>([from]);
  for (const route of routes) {
    const last = route[route.length - 1];
    if (last === to) return route.slice(1);
    for (const next of Array.from(LEGAL_TRANSITIONS[last])) {
      if (!seen.has(next)) {
        seen.add(next);
        routes.push([...route, next]);
      }
    }
  }
  throw new Error(`funnel-board: no legal route ${from} -> ${to}`);
}

async function moveCard(id: string, to: Task['status'], reason: string, columns: Columns): Promise<void> {
  const card = readCard(id);
  if (!card || card.archived_at) return;
  const route = legalRoute(card.status, to);
  if (route.length === 0) {
    // transition() ignores extraColumns when the status does not change.
    const names = Object.keys(columns);
    run(`UPDATE tasks SET ${names.map((n) => `${n} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [
      ...names.map((n) => columns[n]),
      new Date().toISOString(),
      id,
    ]);
    broadcastCard('task_updated', id);
    return;
  }
  let from = card.status;
  for (const [i, next] of Array.from(route.entries())) {
    await transition(id, next, {
      actor: 'funnel-board',
      reason,
      operatorOverride: true,
      extraColumns: { ...(from === 'blocked' ? UNBLOCKED : {}), ...(i === route.length - 1 ? columns : {}) },
    });
    from = next;
  }
}

function blockColumns(description: string, needsOwner: boolean, line: string): Columns {
  return {
    description,
    block_reason: `${needsOwner ? 'we need something from you' : 'our side'}: ${line}`,
    block_needs: line,
    block_audience: needsOwner ? 'OWNER' : 'SYSTEM',
    blocked_on_human: needsOwner ? 'owner' : 'operator',
    ask: line,
  };
}

/** The folder a workspace path is under: same base and default as the file preview route, which has to serve it. */
export const workspaceBase = (): string =>
  (process.env.WORKSPACE_BASE_PATH || '~/projects').replace(/^~/, process.env.HOME || '');

/** Registers the event's result on the card; false when it cannot be reached. */
function registerResult(cardId: string, ref: string, title: string, now: string): boolean {
  if (HTTPS_URL.test(ref)) {
    // registerDeliverable() only writes file rows.
    if (!queryOne('SELECT id FROM task_deliverables WHERE task_id = ? AND path = ?', [cardId, ref])) {
      run(
        `INSERT INTO task_deliverables (id, task_id, deliverable_type, title, path, created_at)
         VALUES (?, ?, 'url', ?, ?, ?)`,
        [uuidv4(), cardId, title, ref, now],
      );
    }
    return true;
  }
  if (!WORKSPACE_PATH.test(ref)) return false;
  const base = workspaceBase();
  const file = path.resolve(base, ref);
  try {
    // realpath, so a link inside the folder cannot point outside it.
    if (!realpathSync(file).startsWith(realpathSync(base) + path.sep)) return false;
  } catch {
    return false;
  }
  const stats = fileStats(file);
  if (!stats || stats.bytes === 0) return false;
  if (bundleReverifyEnabled() && isBundleDeliverablePath(file) && !verifyPresentationBundleDeliverable(file).ok) return false;
  registerDeliverable(cardId, { path: file, mime: 'application/octet-stream', bytes: stats.bytes, sha256: stats.sha256, title });
  return true;
}

/** The approval a blocked funnel card is waiting for, or null. */
export function cardApprovalId(cardId: string): string | null {
  const row = queryOne<{ approval_id: string | null }>(
    `SELECT json_extract(a.metadata, '$.approval_id') AS approval_id
       FROM task_activities a JOIN tasks t ON t.id = a.task_id
      WHERE a.task_id = ? AND t.status = 'blocked' AND json_valid(a.metadata)
        AND json_extract(a.metadata, '$.kind') = 'funnel_block'
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`,
    [cardId],
  );
  return row?.approval_id ?? null;
}

// ── The two whole-campaign writes ───────────────────────────────────────────

/** Blocked if any stage is, else In Progress while any stage is open, else live. */
async function updateMainCard(campaignId: string, runId: string, door: string, now: string): Promise<void> {
  const mainId = `${campaignId}:main`;
  const stages = queryAll<Card & { title: string; stage_slug: string; block_audience: string | null; ask: string | null }>(
    `SELECT id, status, archived_at, title, stage_slug, block_audience, ask FROM tasks
      WHERE campaign_id = ? AND source = ? AND stage_slug <> 'main' AND archived_at IS NULL`,
    [campaignId, FUNNEL_CAMPAIGN_SOURCE],
  );

  const blocked = stages.filter((s) => s.status === 'blocked');
  if (blocked.length > 0) {
    const onOwner = blocked.filter((s) => s.block_audience === 'OWNER');
    const naming = onOwner.length > 0 ? onOwner : blocked;
    const line = `${naming.map((s) => s.title).join(', ')}: ${naming[0].ask}`;
    await moveCard(mainId, 'blocked', line, blockColumns(describe(runId, 'main', line, door), onOwner.length > 0, line));
    return;
  }

  const pages = stages.find((s) => s.stage_slug === 'pages');
  const live =
    pages && stages.every((s) => s.status === 'done')
      ? queryOne<{ path: string }>(
          `SELECT path FROM task_deliverables WHERE task_id = ? AND deliverable_type = 'url'
            ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          [pages.id],
        )?.path
      : undefined;
  if (live) {
    registerResult(mainId, live, 'Live address', now);
    await moveCard(mainId, 'done', 'The campaign is live', { description: describe(runId, 'main', `Live: ${live}`, door) });
    return;
  }
  const line = 'Working on the campaign';
  await moveCard(mainId, 'in_progress', line, { description: describe(runId, 'main', line, door) });
}

function archiveOpenCards(campaignId: string, message: string, now: string): void {
  const open = queryAll<{ id: string }>(
    `SELECT id FROM tasks WHERE campaign_id = ? AND source = ? AND archived_at IS NULL AND status <> 'done'`,
    [campaignId, FUNNEL_CAMPAIGN_SOURCE],
  );
  transaction(() => {
    for (const { id } of open) {
      run('UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?', [now, now, id]);
      note(id, message, null, now);
    }
  });
  for (const { id } of open) broadcastCard('task_updated', id);
}

// ── Entry points ────────────────────────────────────────────────────────────

let queue: Promise<unknown> = Promise.resolve();

/**
 * Puts one stored step event on the board. Events are applied one at a time:
 * a move takes several awaited transitions, and two interleaved ones would lose
 * the status check between them.
 * shortcut: the queue is per process, use a database lease if Command Center
 * ever runs more than one server process.
 */
export function applyStepEvent(event: FunnelStepEvent): Promise<FunnelBoardResult> {
  const result = queue.then(() => applyOne(event));
  queue = result.catch(() => undefined);
  return result;
}

async function applyOne(event: FunnelStepEvent): Promise<FunnelBoardResult> {
  if (process.env.FUNNEL_BOARD_DISABLED === '1') return { applied: false, reason: 'disabled' };
  const stage = STAGES.find((s) => s.key === event.stage);
  const state = text(event.stage_state);
  if (event.event_type !== 'step' || !stage || !STAGE_STATES.includes(state)) return { applied: false, reason: 'no_stage' };

  const runId = text(event.run_id);
  const eventId = text(event.event_id);
  const eventWorkspaceId = text(event.workspace_id);
  // storeFunnelEvent has already proven client_id is the caller's company, and that the workspace is not another's.
  const companyId = text(event.client_id) || workspaceCompany(eventWorkspaceId);
  if (!runId || !eventId || !companyId) return { applied: false, reason: 'invalid' };

  const markerId = `funnel-board:${companyId}:${eventId}`;
  if (queryOne('SELECT id FROM events WHERE id = ?', [markerId])) return { applied: false, reason: 'replay' };

  ensureCampaignCompanyColumn();
  const campaignId = campaignIdFor(companyId, runId);
  const mainId = `${campaignId}:main`;
  const cardId = `${campaignId}:${stage.key}`;
  // A late event must not bring a cancelled campaign back.
  if (readCard(mainId)?.archived_at) return { applied: false, reason: 'cancelled', campaignId };

  const now = new Date().toISOString();
  const line = text(event.line) || stage.title;
  const door = text(event.origin?.door);
  const approvalId = text(event.approval_id) || null;

  if (state === 'cancelled') {
    archiveOpenCards(campaignId, /^cancelled by /i.test(line) ? line : `Cancelled by request from ${DOORS[door] ?? 'the campaign engine'}: ${line}`, now);
  } else {
    const created = transaction(() => {
      const main = boardFor(companyId, MAIN.department, eventWorkspaceId);
      run(
        `INSERT OR IGNORE INTO campaigns (id, name, description, status, department_ids, workspace_id, company_id, created_at, updated_at)
         VALUES (?, ?, ?, 'active', '[]', ?, ?, ?, ?)`,
        [campaignId, `Campaign: ${runId}`, `[${FUNNEL_CAMPAIGN_SOURCE}] run=${runId}`, main.workspaceId, companyId, now, now],
      );
      const made: string[] = [];
      for (const card of [{ ...MAIN, title: `Campaign: ${runId}` }, stage]) {
        const id = `${campaignId}:${card.key}`;
        if (readCard(id)) continue;
        const board = boardFor(companyId, card.department, eventWorkspaceId);
        run(
          `INSERT INTO tasks (id, title, description, status, priority, workspace_id, department, campaign_id, stage_slug, source, created_at, updated_at)
           VALUES (?, ?, ?, 'backlog', 'medium', ?, ?, ?, ?, ?, ?, ?)`,
          [id, card.title, describe(runId, card.key, line, door), board.workspaceId, board.department, campaignId, card.key, FUNNEL_CAMPAIGN_SOURCE, now, now],
        );
        made.push(id);
      }
      return made;
    });
    for (const id of created) broadcastCard('task_created', id);

    const description = describe(runId, stage.key, line, door);
    if (state === 'waiting_on_owner' || state === 'failed') {
      const needsOwner = state === 'waiting_on_owner' || approvalId !== null;
      await moveCard(cardId, 'blocked', line, blockColumns(description, needsOwner, line));
      note(cardId, line, { kind: 'funnel_block', approval_id: approvalId, run_id: runId, stage: stage.key }, now);
    } else if (state === 'done' && registerResult(cardId, text(event.result_ref), `${stage.title} result`, now)) {
      await moveCard(cardId, 'done', line, { description });
    } else {
      await moveCard(cardId, state === 'checking' ? 'testing' : 'in_progress', line, { description });
      if (state === 'done') {
        note(cardId, `${stage.title} was reported done, but its result could not be opened, so the card stays In Progress.`, null, now);
      }
    }
    await updateMainCard(campaignId, runId, door, now);
    adoptLinkedCards(event, companyId, campaignId, now);
  }

  // Written last, so an event that failed part way is applied again on retry.
  run(`INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, 'funnel_board_applied', ?, ?, ?)`, [
    markerId,
    readCard(cardId) ? cardId : null,
    `${stage.title}: ${line}`,
    now,
  ]);
  return { applied: true, campaignId };
}

/**
 * A campaign's cards, main card first, archived ones included. Pass the company:
 * two companies can hold the same run id, and without it such a run returns
 * nothing instead of one company's cards to the other.
 */
export function listFunnelCards(runId: string, companyId?: string): FunnelCard[] {
  ensureCampaignCompanyColumn();
  const campaigns = queryAll<{ id: string; company_id: string }>(
    `SELECT id, company_id FROM campaigns WHERE (id = 'ufa-' || ? OR id = 'ufa-' || company_id || ':' || ?)`,
    [runId, runId],
  ).filter((c) => !companyId || c.company_id === companyId);
  if (campaigns.length !== 1) return [];
  const order = ['main', ...STAGES.map((s) => s.key as string)];
  return queryAll<Task & { campaign_id: string; stage_slug: string }>(
    'SELECT * FROM tasks WHERE campaign_id = ? AND source = ?',
    [campaigns[0].id, FUNNEL_CAMPAIGN_SOURCE],
  )
    .map((card) => ({ ...card, company_id: campaigns[0].company_id }))
    .sort((a, b) => order.indexOf(a.stage_slug) - order.indexOf(b.stage_slug));
}
