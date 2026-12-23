/**
 * funnel-board-links.ts (F55): the read model for a campaign's board links and
 * delivery status. funnelBoardProjection() is the one entry point.
 *
 * Everything here is a read. It creates, moves and re-parents no card and no
 * campaign, dispatches no ad job, stores no event and sends nothing, so a redraw
 * can never duplicate a campaign or notify a client.
 *
 * Out-of-order events: K01 applies events in arrival order, so a late event can
 * leave a card behind. Each stage is read again from its latest step event by
 * occurred_at (a tie goes to the later stored one). `board_lane` is where the
 * card is, `lane` is where the latest event puts it, and `repaired` says the two
 * differ. Nothing is moved on the board. Alerts and check-ins are read by time too.
 *
 * Single ownership: a linked card belongs to this run only when it is this
 * company's and is not tucked under a card outside this campaign.
 */
import { queryAll, queryOne } from '@/lib/db';
import { taskToColumnId } from '@/lib/board-projection';
import { listFunnelCards, type FunnelCard } from '@/lib/funnel-board';
import { getAdCampaign } from '@/lib/ad-campaigns';
import {
  FUNNEL_ALERT_STATES,
  FUNNEL_REPORT_STATUSES,
  FUNNEL_STAGES,
  listFunnelEvents,
  listReportReceipts,
  readFunnelRun,
  readFunnelRunByRunId,
  type FunnelAlert,
  type FunnelEvent,
  type FunnelScope,
} from '@/lib/funnel-runs';

export type FunnelDeliveryStatus = (typeof FUNNEL_REPORT_STATUSES)[number];

/** The lane K01 moves a card to for each stage state; done and cancelled have their own rules. */
const STAGE_LANES: Record<string, string> = {
  working: 'in_progress',
  checking: 'review',
  waiting_on_owner: 'blocked',
  failed: 'blocked',
};

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

interface TaskRow {
  id: string;
  title: string;
  status: string;
  stage_slug: string | null;
  department: string | null;
  parent_task_id: string | null;
  campaign_id: string | null;
  workspace_id: string | null;
  source: string | null;
  archived_at: string | null;
}

export interface FunnelLinkedCard {
  card_id: string;
  title: string;
  status: string;
  role: string;
  stage_slug: string | null;
  parent_task_id: string | null;
  campaign_id: string | null;
  source: string | null;
  archived: boolean;
}

export interface FunnelBoardCard {
  card_id: string;
  stage: string;
  title: string;
  role: string;
  board_status: string;
  /** The board column the card is in now, or 'archived'. */
  board_lane: string;
  /** The stage_state of the stage's latest step event by occurred_at. */
  stage_state: string | null;
  stage_state_at: string | null;
  /** The column that event puts the card in; board_lane when nothing arrived out of order. */
  lane: string;
  repaired: boolean;
  pieces: {
    total: number;
    done: number;
    /** The board's own line, e.g. "8 pieces inside, 6 done"; null while nothing sits inside. */
    line: string | null;
    cards: FunnelLinkedCard[];
  };
}

export interface FunnelSop07Projection {
  funnel_epic_id: string;
  epic: FunnelLinkedCard | null;
  stage_cards: FunnelLinkedCard[];
}

/** One existing Skill 48 ad job, read by its job id. */
export interface FunnelAdJobProjection {
  ad_job_id: string;
  name: string | null;
  status: string | null;
  cards: FunnelLinkedCard[];
  total: number;
  done: number;
}

export interface FunnelDeliveryEntry {
  report_id: string;
  revision: number;
  period: { start: string; end: string };
  channel: string;
  delivery_key: string;
  provider_status: FunnelDeliveryStatus;
  /** True only for a provider_status of "delivered": sent and unknown are not proof. */
  delivered: boolean;
  corrects_report_id: string | null;
}

/** A queued command, exactly as the engine will read it. */
export type FunnelPendingAction = Dict & { command_id: string };

export interface FunnelCheckIn {
  worker: string;
  at: string;
  next_due_at: string | null;
}

export interface FunnelRoleSummary {
  role: string;
  total: number;
  done: number;
  by_status: Record<string, number>;
  card_ids: string[];
}

export interface FunnelBoardProjection {
  client_id: string;
  location_id: string;
  run_id: string;
  links: {
    campaign_run_id: string;
    campaign_row_id: string;
    funnel_epic_id: string | null;
    ad_job_ids: string[];
    build_card_ids: string[];
  };
  cards: FunnelBoardCard[];
  sop07: FunnelSop07Projection | null;
  ad_jobs: FunnelAdJobProjection[];
  delivery_history: FunnelDeliveryEntry[];
  pending_actions: FunnelPendingAction[];
  incidents: FunnelAlert[];
  last_check: FunnelCheckIn | null;
  scheduled_time: string | null;
  role_summaries: FunnelRoleSummary[];
}

const TASK_FIELDS =
  'id, title, status, stage_slug, department, parent_task_id, campaign_id, workspace_id, source, archived_at';

const readTask = (id: string) => queryOne<TaskRow>(`SELECT ${TASK_FIELDS} FROM tasks WHERE id = ?`, [id]) ?? null;
const childrenOf = (id: string) =>
  queryAll<TaskRow>(`SELECT ${TASK_FIELDS} FROM tasks WHERE parent_task_id = ? ORDER BY id`, [id]);
const isDone = (card: { status: string }) => card.status === 'done';

function toLinkedCard(row: TaskRow): FunnelLinkedCard {
  return {
    card_id: row.id,
    title: row.title,
    status: row.status,
    role: text(row.department) || 'unassigned',
    stage_slug: row.stage_slug,
    parent_task_id: row.parent_task_id || null,
    campaign_id: row.campaign_id,
    source: row.source,
    archived: Boolean(row.archived_at),
  };
}

/** The same-company rule K04 tucks by; that one is not exported and this unit may not edit it. */
function inCompany(card: TaskRow, companyId: string): boolean {
  const workspaceCompany = card.workspace_id
    ? queryOne<{ company_id: string | null }>('SELECT company_id FROM workspaces WHERE id = ?', [card.workspace_id])?.company_id
    : null;
  if (workspaceCompany === companyId) return true;
  if (queryOne('SELECT task_id FROM task_request_keys WHERE task_id = ? AND company_id = ? LIMIT 1', [card.id, companyId])) return true;
  if (workspaceCompany || !card.campaign_id) return false;
  const campaign = queryOne<{ company_id: string | null }>('SELECT company_id FROM campaigns WHERE id = ?', [card.campaign_id]);
  return campaign?.company_id === companyId;
}

// ── Stage cards, repaired from the stored events ────────────────────────────

interface Standing {
  state: string;
  at: string;
  resultRef: string;
  /** An event that happened earlier was stored after this one. */
  outOfOrder: boolean;
}

function stageStandings(events: FunnelEvent[]): Map<string, Standing> {
  const latest = new Map<string, FunnelEvent>();
  const lastStored = new Map<string, FunnelEvent>();
  for (const event of events) {
    const state = text(event.stage_state);
    if (event.event_type !== 'step' || !text(event.stage) || !state) continue;
    // A cancel is for the whole campaign, whichever stage it names.
    for (const stage of state === 'cancelled' ? FUNNEL_STAGES : [text(event.stage)]) {
      lastStored.set(stage, event);
      const current = latest.get(stage);
      if (!current || event.occurred_at >= current.occurred_at) latest.set(stage, event);
    }
  }
  return new Map(
    [...latest].map(([stage, event]) => [
      stage,
      {
        state: text(event.stage_state),
        at: event.occurred_at,
        resultRef: text(event.result_ref),
        outOfOrder: lastStored.get(stage) !== event,
      },
    ]),
  );
}

const resultsOf = (cardId: string) =>
  queryAll<{ path: string | null; deliverable_type: string }>(
    'SELECT path, deliverable_type FROM task_deliverables WHERE task_id = ?',
    [cardId],
  );

/** Where the stage's latest event puts its card, by K01's own rules. */
function stageLane(card: FunnelCard, boardLane: string, standing: Standing | undefined): string {
  // K01 never brings an archived card back, and in order the board is already right.
  if (boardLane === 'archived' || !standing?.outOfOrder) return boardLane;
  if (standing.state === 'cancelled') return isDone(card) ? boardLane : 'archived';
  if (standing.state === 'done') {
    // Done counts only when K01 could open the result and registered it.
    const ref = standing.resultRef;
    const opened = ref !== '' && resultsOf(card.id).some(({ path }) => path === ref || path?.endsWith(`/${ref}`));
    return opened ? 'done' : boardLane;
  }
  return STAGE_LANES[standing.state] ?? boardLane;
}

/** The main card follows its stage cards, so it is repaired when one of them is. */
function mainLane(boardLane: string, stages: FunnelBoardCard[]): string {
  const repaired = stages.filter((s) => s.repaired);
  if (boardLane === 'archived' || repaired.length === 0) return boardLane;
  if (repaired.some((s) => s.lane === 'archived')) return boardLane === 'done' ? boardLane : 'archived';
  const open = stages.filter((s) => s.lane !== 'archived');
  if (open.some((s) => s.lane === 'blocked')) return 'blocked';
  const pages = open.find((s) => s.stage === 'pages');
  const live =
    pages && open.every((s) => s.lane === 'done') && resultsOf(pages.card_id).some((r) => r.deliverable_type === 'url');
  return live ? 'done' : 'in_progress';
}

function boardCards(raw: FunnelCard[], events: FunnelEvent[], companyId: string): FunnelBoardCard[] {
  const standings = stageStandings(events);
  const cards = raw.map((card): FunnelBoardCard => {
    const standing = standings.get(card.stage_slug);
    const boardLane = card.archived_at ? 'archived' : taskToColumnId(card);
    const lane = stageLane(card, boardLane, standing);
    // Counted the way the board counts: every card inside, before the company filter on what is listed.
    const inside = childrenOf(card.id);
    const total = inside.length;
    const done = inside.filter(isDone).length;
    return {
      card_id: card.id,
      stage: card.stage_slug,
      title: card.title,
      role: text(card.department) || 'unassigned',
      board_status: card.status,
      board_lane: boardLane,
      stage_state: standing?.state ?? null,
      stage_state_at: standing?.at ?? null,
      lane,
      repaired: lane !== boardLane,
      pieces: {
        total,
        done,
        line: total === 0 ? null : `${total} ${total === 1 ? 'piece' : 'pieces'} inside, ${done} done`,
        cards: inside.filter((piece) => inCompany(piece, companyId)).map(toLinkedCard),
      },
    };
  });
  const stages = cards.filter((card) => card.stage !== 'main');
  return cards.map((card) => {
    if (card.stage !== 'main') return card;
    const lane = mainLane(card.board_lane, stages);
    return { ...card, lane, repaired: lane !== card.board_lane };
  });
}

// ── Linked cards ────────────────────────────────────────────────────────────

/** The ids the run's step events name under `links`. */
function eventLinks(events: FunnelEvent[], name: 'ad_job_id' | 'build_card_id'): string[] {
  return events.flatMap((event) => {
    const id = event.event_type === 'step' && isDict(event.links) ? text(event.links[name]) : '';
    return id ? [id] : [];
  });
}

/** null when the job is another company's or sits inside another campaign. */
function adJob(jobId: string, isOurs: (card: TaskRow) => boolean, companyId: string): FunnelAdJobProjection | null {
  const { campaign, cards } = getAdCampaign(jobId, { companyId });
  if (!isDict(campaign)) return null;
  const ours = (cards as unknown as TaskRow[]).filter(isOurs).map(toLinkedCard);
  if (ours.length === 0 && (cards.length > 0 || campaign.company_id !== companyId)) return null;
  return {
    ad_job_id: jobId,
    name: text(campaign.name) || null,
    status: text(campaign.status) || null,
    cards: ours,
    total: ours.length,
    done: ours.filter(isDone).length,
  };
}

// ── Delivery, queue, incidents, checks ──────────────────────────────────────

function deliveryHistory(scope: FunnelScope, runId: string): FunnelDeliveryEntry[] {
  return listReportReceipts(scope, runId).map((receipt) => {
    // A status outside the frozen list is unknown, never a delivery.
    const status = FUNNEL_REPORT_STATUSES.find((s) => s === receipt.provider_status) ?? 'unknown';
    const period = isDict(receipt.period) ? receipt.period : {};
    // recipient_ref is left out, as F52's reports route does.
    return {
      report_id: receipt.report_id,
      revision: typeof receipt.revision === 'number' ? receipt.revision : 1,
      period: { start: text(period.start), end: text(period.end) },
      channel: receipt.channel,
      delivery_key: receipt.delivery_key,
      provider_status: status,
      delivered: status === 'delivered',
      corrects_report_id: text(receipt.corrects_report_id) || null,
    };
  });
}

/**
 * Queued commands no step event has answered. The same read as F52's
 * pendingCommandsFor, which lives in a route folder and pulls in next/server.
 */
function pendingActions(scope: FunnelScope, runId: string, events: FunnelEvent[]): FunnelPendingAction[] {
  const answered = new Set(events.filter((e) => e.event_type === 'step').map((e) => text(e.command_id)));
  return queryAll<{ command: string | null }>(
    `SELECT json_extract(metadata, '$.command') AS command FROM events
      WHERE type = 'funnel_command' AND json_valid(metadata)
        AND json_extract(metadata, '$.company_id') = ?
        AND json_extract(metadata, '$.location_id') = ?
        AND json_extract(metadata, '$.run_id') = ?
        AND json_type(metadata, '$.command') = 'object'
      ORDER BY created_at, rowid`,
    [scope.companyId, scope.locationId, runId],
  )
    .map((row) => JSON.parse(String(row.command)) as FunnelPendingAction)
    .filter((command) => text(command.command_id) !== '' && !answered.has(command.command_id));
}

/**
 * Open and acknowledged alerts, newest first. An alert reaches Command Center as
 * a stored event or as an incident row, so both are read; per repeat_key the one
 * last seen latest wins, and at the same time the further state does.
 */
function incidents(scope: FunnelScope, runId: string, events: FunnelEvent[]): FunnelAlert[] {
  const rows = queryAll<FunnelAlert>(
    `SELECT alert_kind, page_key, state, repeat_key, first_seen_at, last_seen_at, line FROM funnel_incidents
      WHERE company_id = ? AND location_id = ? AND run_id = ?`,
    [scope.companyId, scope.locationId, runId],
  );
  const told = events.flatMap((event) =>
    event.event_type === 'alert' && isDict(event.body) && isDict(event.body.alert)
      ? [event.body.alert as unknown as FunnelAlert]
      : [],
  );
  const progress = (alert: FunnelAlert) => FUNNEL_ALERT_STATES.indexOf(alert.state);
  const latest = new Map<string, FunnelAlert>();
  for (const alert of [...rows, ...told]) {
    const current = latest.get(alert.repeat_key);
    const newer =
      !current ||
      alert.last_seen_at > current.last_seen_at ||
      (alert.last_seen_at === current.last_seen_at && progress(alert) > progress(current));
    if (newer) latest.set(alert.repeat_key, alert);
  }
  return [...latest.values()]
    .filter((alert) => alert.state !== 'recovered')
    .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at) || a.repeat_key.localeCompare(b.repeat_key));
}

function latestCheckIn(events: FunnelEvent[]): FunnelCheckIn | null {
  let best: FunnelCheckIn | null = null;
  for (const event of events) {
    if (event.event_type !== 'check_in' || !isDict(event.body)) continue;
    if (best && event.occurred_at < best.at) continue;
    best = { worker: text(event.body.worker), at: event.occurred_at, next_due_at: text(event.body.next_due_at) || null };
  }
  return best;
}

// ── Role summaries ──────────────────────────────────────────────────────────

/** One summary per role. A card counts once; a card inside a stage card counts for that stage card's role. */
function roleSummaries(cards: FunnelBoardCard[], linked: FunnelLinkedCard[]): FunnelRoleSummary[] {
  const seen = new Set<string>();
  const byRole = new Map<string, FunnelRoleSummary>();
  const add = (id: string, role: string, status: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const summary = byRole.get(role) ?? { role, total: 0, done: 0, by_status: {}, card_ids: [] };
    summary.total += 1;
    if (status === 'done') summary.done += 1;
    summary.by_status[status] = (summary.by_status[status] ?? 0) + 1;
    summary.card_ids.push(id);
    byRole.set(role, summary);
  };
  for (const card of cards) {
    add(card.card_id, card.role, card.board_status);
    for (const piece of card.pieces.cards) add(piece.card_id, card.role, piece.status);
  }
  for (const card of linked) add(card.card_id, card.role, card.status);
  return [...byRole.values()].sort((a, b) => a.role.localeCompare(b.role));
}

/**
 * The projection for one run (its run_id or campaign_run_id) in the caller's
 * company and location, or null when that company and location have no such run.
 */
export function funnelBoardProjection(scope: FunnelScope, runId: string): FunnelBoardProjection | null {
  const run = readFunnelRunByRunId(scope, runId) ?? readFunnelRun(scope, runId);
  if (!run) return null;
  const companyId = run.company_id;
  const scoped: FunnelScope = { companyId, locationId: run.location_id };
  const events = listFunnelEvents(scoped, run.run_id);
  const raw = listFunnelCards(run.run_id, companyId);
  const cards = boardCards(raw, events, companyId);

  const cardIds = new Set(cards.map((card) => card.card_id));
  const isOurs = (card: TaskRow) =>
    inCompany(card, companyId) && (!card.parent_task_id || cardIds.has(card.parent_task_id));
  const inside = (stage: string) => cards.find((card) => card.stage === stage)?.pieces.cards ?? [];
  const unique = (ids: (string | null)[]) => [...new Set(ids.filter((id): id is string => Boolean(id)))].sort();

  // The tucked cards name their links too, so a link outlives the pruning of old events.
  const namedJobs = unique([
    run.ad_job_id,
    ...eventLinks(events, 'ad_job_id'),
    ...inside('ads').filter((c) => c.source === 'ad-campaign').map((c) => c.campaign_id),
  ]);
  const adJobs = namedJobs.flatMap((id) => adJob(id, isOurs, companyId) ?? []);
  const namedBuilds = unique([
    ...eventLinks(events, 'build_card_id'),
    ...inside('pages').filter((c) => c.source !== 'funnel-work-order').map((c) => c.card_id),
  ]);

  const epicCard = run.funnel_epic_id ? readTask(run.funnel_epic_id) : null;
  const sop07: FunnelSop07Projection | null = run.funnel_epic_id
    ? {
        funnel_epic_id: run.funnel_epic_id,
        epic: epicCard && isOurs(epicCard) ? toLinkedCard(epicCard) : null,
        stage_cards: childrenOf(run.funnel_epic_id).filter((c) => inCompany(c, companyId)).map(toLinkedCard),
      }
    : null;
  const lastCheck = latestCheckIn(events);

  return {
    client_id: companyId,
    location_id: run.location_id,
    run_id: run.run_id,
    links: {
      campaign_run_id: run.campaign_run_id,
      // K01 adds the company id to the row id when another company holds the plain one.
      campaign_row_id: raw[0]?.campaign_id ?? run.campaign_row_id,
      funnel_epic_id: run.funnel_epic_id,
      // A link not on this board yet is kept; one that belongs elsewhere is not.
      ad_job_ids: namedJobs.filter(
        (id) => adJobs.some((job) => job.ad_job_id === id) || !queryOne('SELECT id FROM campaigns WHERE id = ?', [id]),
      ),
      build_card_ids: namedBuilds.filter((id) => {
        const card = readTask(id);
        return !card || isOurs(card);
      }),
    },
    cards,
    sop07,
    ad_jobs: adJobs,
    delivery_history: deliveryHistory(scoped, run.run_id),
    pending_actions: pendingActions(scoped, run.run_id, events),
    incidents: incidents(scoped, run.run_id, events),
    last_check: lastCheck,
    scheduled_time: lastCheck?.next_due_at ?? null,
    role_summaries: roleSummaries(cards, [
      ...(sop07?.epic ? [sop07.epic] : []),
      ...(sop07?.stage_cards ?? []),
      ...adJobs.flatMap((job) => job.cards),
    ]),
  };
}
