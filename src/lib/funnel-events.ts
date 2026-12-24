/**
 * funnel-events.ts (F52) — the one function that stores an event and moves the board.
 *
 * Connection point 2: step, card and named events travel to Command Center on
 * `POST /api/funnel-runs/{id}/events`. This function does that work once:
 *
 *   1. checks the event against the frozen step/card/named shapes and the caller's
 *      verified scope (client, location, run, workspace);
 *   2. stores it once through F51's `recordFunnelEvent` (a replay is free; changed
 *      content for the same event id is a conflict; nothing is written on a refusal);
 *   3. for a NEWLY stored event only, calls K01's `applyStepEvent` once. A failure
 *      of the board writer never fails the event.
 *
 * The route calls this and stores an event in no other way, so whoever brings an
 * event later (phase two brings the app's events this way) is treated the same.
 * A direct call and the route give the same stored event, the same cards and the
 * same answer for the same input.
 */
import { queryOne } from '@/lib/db';
import { FUNNEL_ORIGIN_DOORS, recordFunnelEvent, type FunnelEvent } from '@/lib/funnel-runs';
import {
  applyStepEvent,
  listFunnelCards,
  type FunnelBoardResult,
  type FunnelCard,
  type FunnelStepEvent,
} from '@/lib/funnel-board';
import { FUNNEL_OBJECT_KINDS, FUNNEL_WORKING_MODES } from '@/lib/funnel-commands';

export interface FunnelEventScope {
  companyId: string;
  locationId: string;
  runId: string;
}

export interface StoreFunnelEventDeps {
  /** Test seam: the board writer. Defaults to K01's applyStepEvent. */
  applyStepEvent?: (event: FunnelStepEvent) => Promise<FunnelBoardResult> | FunnelBoardResult;
}

export interface FunnelEventAnswer {
  ok: boolean;
  status: number;
  event?: FunnelEvent;
  replayed?: boolean;
  board?: { applied: boolean; reason?: string; campaignId?: string };
  cards?: FunnelCard[];
  error?: string;
  detail?: string;
}

export const FUNNEL_STEP_NAMES = [
  'campaign.start', 'campaign.cancel', 'access.check', 'site.scan', 'offer.confirm', 'audiences.propose',
  'audiences.confirm', 'pages.plan', 'ads.propose', 'ads.choose', 'ads.write', 'ads.draft', 'ads.launch',
  'pictures.order', 'pictures.make', 'pictures.check', 'pictures.store', 'page.brief', 'page.words',
  'page.design', 'page.section', 'page.assemble', 'page.check', 'page.look', 'page.repair', 'page.version_b',
  'page.change', 'page.approve', 'page.install', 'page.publish', 'page.undo', 'form.fields', 'form.build',
  'follow_up.write', 'follow_up.draft', 'follow_up.turn_on', 'tracking.set_up', 'journey.set_up',
  'test.register', 'test.start', 'test.read', 'test.decide', 'test.finish', 'numbers.import', 'health.check',
  'campaign.restore', 'report.write', 'report.send', 'command.run',
] as const;

const FUNNEL_STEP_STATES = ['waiting', 'now', 'done', 'failed'] as const;
const FUNNEL_STAGE_STATES = ['working', 'checking', 'waiting_on_owner', 'failed', 'done', 'cancelled'] as const;
const FUNNEL_STAGES = ['plan', 'ads', 'pictures', 'pages', 'follow-up'] as const;
const FUNNEL_COMMAND_OUTCOMES = ['done', 'refused'] as const;
const FUNNEL_BOX_CARD_KINDS = ['ad', 'audience_plan', 'page', 'quiz', 'report', 'question'] as const;
/** The app's added kinds (the engine's card_event.json). A refused card stops the cloud sync for the whole company. */
const FUNNEL_APP_CARD_KINDS = [
  'picture', 'stopped', 'block_map', 'history_list', 'versions_list', 'map', 'links', 'tile_data', 'tile_request',
  'quiz_steps', 'design',
] as const;
const FUNNEL_CARD_KINDS = [...FUNNEL_BOX_CARD_KINDS, ...FUNNEL_APP_CARD_KINDS] as const;
const FUNNEL_CARD_STATES = ['draft', 'waiting_on_owner', 'blocked', 'ready', 'live', 'done'] as const;
const FUNNEL_PICTURE_VIEWS = ['phone', 'desktop', 'creative', 'form'] as const;
const FUNNEL_ALERT_KINDS = [
  'page_error_spike', 'tracking_stopped', 'slow_page', 'ad_account_disconnected', 'integration_disconnected',
] as const;
const FUNNEL_ALERT_STATES = ['open', 'acknowledged', 'recovered'] as const;

const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const TIME = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]Z$/;
const WORKSPACE_PATH = /^(?![/~])(?!(.*\/)?\.\.(\/|$))[^\\:\r\n]{1,400}$/;
const HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?$/;
const LINE = /^[^\r\n]{1,300}$/;
const EVENT_NAME = /^[a-z][a-z0-9_]{1,39}$/;
const ACTION_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const TAG = /^[a-z][a-z0-9-]{0,39}$/;

type Dict = Record<string, unknown>;

const isObj = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const isTime = (v: unknown): v is string => typeof v === 'string' && TIME.test(v);
const isLine = (v: unknown): v is string => typeof v === 'string' && LINE.test(v);
const isOneOf = (list: readonly string[], v: unknown): v is string => typeof v === 'string' && list.includes(v);
const isResultRef = (v: unknown): v is string =>
  typeof v === 'string' && (WORKSPACE_PATH.test(v) || HTTPS_URL.test(v));

function onlyKeys(obj: Dict, keys: readonly string[]): string | null {
  const extra = Object.keys(obj).find((k) => !keys.includes(k));
  return extra ? `unexpected field ${extra}` : null;
}

function checkOrigin(origin: unknown): string | null {
  if (origin === undefined) return null;
  if (!isObj(origin)) return 'origin must be an object';
  const wrong = onlyKeys(origin, ['door', 'ref']);
  if (wrong) return `origin: ${wrong}`;
  if (!isOneOf(FUNNEL_ORIGIN_DOORS, origin.door)) return `origin.door must be one of ${FUNNEL_ORIGIN_DOORS.join(', ')}`;
  if (origin.ref !== undefined && (typeof origin.ref !== 'string' || !/^[^\s]{1,200}$/.test(origin.ref))) {
    return 'origin.ref must be one non-empty token with no spaces';
  }
  return null;
}

function checkStep(event: Dict): string | null {
  if (!isOneOf(FUNNEL_STEP_NAMES, event.step)) return 'step must be one of the fixed step names';
  if (!isOneOf(FUNNEL_STEP_STATES, event.state)) return `state must be one of ${FUNNEL_STEP_STATES.join(', ')}`;
  if (!isLine(event.line)) return 'line must be one plain line of at most 300 characters';
  if ((event.command_id === undefined) !== (event.command_outcome === undefined)) {
    return 'command_id and command_outcome travel together';
  }
  if (event.command_id !== undefined) {
    if (!isId(event.command_id)) return 'command_id must be an id';
    if (!isOneOf(FUNNEL_COMMAND_OUTCOMES, event.command_outcome)) {
      return `command_outcome must be one of ${FUNNEL_COMMAND_OUTCOMES.join(', ')}`;
    }
  }
  if (event.stage !== undefined && !isOneOf(FUNNEL_STAGES, event.stage)) {
    return `stage must be one of ${FUNNEL_STAGES.join(', ')}`;
  }
  if (event.stage_state !== undefined && !isOneOf(FUNNEL_STAGE_STATES, event.stage_state)) {
    return `stage_state must be one of ${FUNNEL_STAGE_STATES.join(', ')}`;
  }
  if (event.approval_id !== undefined && !isId(event.approval_id)) return 'approval_id must be an id';
  if (event.result_ref !== undefined && !isResultRef(event.result_ref)) {
    return 'result_ref must be a workspace path or an https address';
  }
  if (event.links !== undefined) {
    if (!isObj(event.links)) return 'links must be an object';
    const wrong = onlyKeys(event.links, ['ad_job_id', 'build_card_id']);
    if (wrong) return `links: ${wrong}`;
    for (const name of ['ad_job_id', 'build_card_id']) {
      if (event.links[name] !== undefined && !isId(event.links[name])) return `links.${name} must be an id`;
    }
  }
  return checkOrigin(event.origin);
}

function checkCard(event: Dict): string | null {
  if (!isOneOf(FUNNEL_CARD_KINDS, event.card_kind)) return `card_kind must be one of ${FUNNEL_CARD_KINDS.join(', ')}`;
  if (!isObj(event.record)) return 'record must be an object';
  const recordWrong = onlyKeys(event.record, ['kind', 'id', 'revision']);
  if (recordWrong) return `record: ${recordWrong}`;
  if (!isOneOf(FUNNEL_OBJECT_KINDS, event.record.kind)) return 'record.kind is not an object kind';
  if (!isId(event.record.id)) return 'record.id must be an id';
  if (event.record.revision !== undefined && !(Number.isInteger(event.record.revision) && (event.record.revision as number) >= 1)) {
    return 'record.revision must be a positive integer';
  }
  if (!isLine(event.title)) return 'title must be one plain line';
  if (!isOneOf(FUNNEL_CARD_STATES, event.state)) return `state must be one of ${FUNNEL_CARD_STATES.join(', ')}`;
  if (event.html_file !== undefined && !(typeof event.html_file === 'string' && WORKSPACE_PATH.test(event.html_file))) {
    return 'html_file must be a workspace path';
  }
  if (event.pictures !== undefined) {
    if (!Array.isArray(event.pictures)) return 'pictures must be an array';
    for (const picture of event.pictures) {
      if (!isObj(picture)) return 'each picture must be an object';
      const wrong = onlyKeys(picture, ['view', 'file']);
      if (wrong) return `picture: ${wrong}`;
      if (!isOneOf(FUNNEL_PICTURE_VIEWS, picture.view)) return `picture.view must be one of ${FUNNEL_PICTURE_VIEWS.join(', ')}`;
      if (typeof picture.file !== 'string' || !WORKSPACE_PATH.test(picture.file)) return 'picture.file must be a workspace path';
    }
  }
  if (event.content !== undefined) {
    if (!isObj(event.content)) return 'content must be an object';
  }
  // shortcut: an app card's content is stored as sent, not checked field by field; check it when a screen here draws it.
  if (isObj(event.content) && isOneOf(FUNNEL_BOX_CARD_KINDS, event.card_kind)) {
    const wrong = onlyKeys(event.content, ['text', 'lines', 'audiences', 'choices']);
    if (wrong) return `content: ${wrong}`;
    if (event.content.text !== undefined && !(typeof event.content.text === 'string' && event.content.text.length >= 1)) {
      return 'content.text must be text';
    }
    if (event.content.lines !== undefined && !(Array.isArray(event.content.lines) && event.content.lines.every(isLine))) {
      return 'content.lines must be plain lines';
    }
    if (event.content.choices !== undefined && !(Array.isArray(event.content.choices) && event.content.choices.every(isLine))) {
      return 'content.choices must be plain lines';
    }
    if (event.content.audiences !== undefined) {
      if (!Array.isArray(event.content.audiences)) return 'content.audiences must be an array';
      for (const audience of event.content.audiences) {
        if (!isObj(audience)) return 'each audience must be an object';
        const wrongA = onlyKeys(audience, ['name', 'tag', 'reason']);
        if (wrongA) return `audience: ${wrongA}`;
        if (!isLine(audience.name) || !isLine(audience.reason)) return 'audience needs a name and a reason';
        if (audience.tag !== undefined && !(typeof audience.tag === 'string' && TAG.test(audience.tag))) {
          return 'audience.tag must be an audience tag';
        }
      }
    }
  }
  if (event.next_actions !== undefined) {
    if (!Array.isArray(event.next_actions)) return 'next_actions must be an array';
    for (const item of event.next_actions) {
      if (!isObj(item)) return 'each next action must be an object';
      const wrong = onlyKeys(item, ['action', 'label']);
      if (wrong) return `next_action: ${wrong}`;
      if (typeof item.action !== 'string' || !ACTION_NAME.test(item.action)) return 'next_action.action must be an action name';
      if (!isLine(item.label)) return 'next_action.label must be one plain line';
    }
  }
  if (event.card_kind === 'page') {
    if (event.html_file === undefined) return 'a page card needs html_file';
    if (event.record.revision === undefined) return 'a page card needs record.revision';
  }
  return checkOrigin(event.origin);
}

function checkAlert(alert: unknown): string | null {
  if (!isObj(alert)) return 'alert must be an object';
  const wrong = onlyKeys(alert, ['alert_kind', 'page_key', 'state', 'repeat_key', 'first_seen_at', 'last_seen_at', 'line']);
  if (wrong) return `alert: ${wrong}`;
  if (!isOneOf(FUNNEL_ALERT_KINDS, alert.alert_kind)) return 'alert.alert_kind is not a known alert kind';
  if (alert.page_key !== null && !isId(alert.page_key)) return 'alert.page_key must be an id or null';
  if (!isOneOf(FUNNEL_ALERT_STATES, alert.state)) return 'alert.state must be open, acknowledged or recovered';
  if (!isId(alert.repeat_key)) return 'alert.repeat_key must be an id';
  if (!isTime(alert.first_seen_at) || !isTime(alert.last_seen_at)) return 'alert times must be UTC times';
  if (!isLine(alert.line)) return 'alert.line must be one plain line';
  return null;
}

function checkNamed(event: Dict): string | null {
  if (typeof event.event_type !== 'string' || !EVENT_NAME.test(event.event_type)) return 'event_type is not a valid event name';
  if (!isObj(event.body)) return 'a named event needs body';
  const body = event.body;
  let problem: string | null = null;
  switch (event.event_type) {
    case 'mode': {
      const wrong = onlyKeys(body, ['working_mode']);
      if (wrong) problem = `body: ${wrong}`;
      else if (!isOneOf(FUNNEL_WORKING_MODES, body.working_mode)) {
        problem = `body.working_mode must be one of ${FUNNEL_WORKING_MODES.join(', ')}`;
      }
      break;
    }
    case 'alert': {
      const wrong = onlyKeys(body, ['alert']);
      problem = wrong ? `body: ${wrong}` : checkAlert(body.alert);
      break;
    }
    case 'check_in': {
      const wrong = onlyKeys(body, ['worker', 'next_due_at']);
      if (wrong) problem = `body: ${wrong}`;
      else if (!isId(body.worker)) problem = 'body.worker must be an id';
      else if (body.next_due_at !== null && !isTime(body.next_due_at)) problem = 'body.next_due_at must be a UTC time or null';
      break;
    }
    case 'routing': {
      const wrong = onlyKeys(body, ['destination', 'active_tests']);
      if (wrong) problem = `body: ${wrong}`;
      else if (!isObj(body.destination) || !Array.isArray(body.active_tests)) problem = 'body needs destination and active_tests';
      break;
    }
    case 'numbers': {
      const wrong = onlyKeys(body, ['period', 'figures', 'freshness']);
      if (wrong) problem = `body: ${wrong}`;
      else if (!isObj(body.period) || !Array.isArray(body.figures) || !Array.isArray(body.freshness)) {
        problem = 'body needs period, figures and freshness';
      }
      break;
    }
    case 'recommendation': {
      const wrong = onlyKeys(body, ['recommendation']);
      if (wrong) problem = `body: ${wrong}`;
      else if (!isObj(body.recommendation)) problem = 'body.recommendation must be an object';
      break;
    }
    case 'run': {
      const wrong = onlyKeys(body, ['campaign']);
      if (wrong) problem = `body: ${wrong}`;
      else if (!isObj(body.campaign)) problem = 'body.campaign must be an object';
      break;
    }
    default:
      break;
  }
  return problem ?? checkOrigin(event.origin);
}

function refuse(status: number, error: string, detail: string): FunnelEventAnswer {
  return { ok: false, status, error, detail };
}

/**
 * Store one event once and, when it is new, move the board once. The route and a
 * direct caller both go through here.
 */
export async function storeFunnelEvent(
  scope: FunnelEventScope,
  raw: unknown,
  deps: StoreFunnelEventDeps = {},
): Promise<FunnelEventAnswer> {
  if (!isObj(raw)) return refuse(400, 'invalid_input', 'event must be an object');
  const event: Dict = { ...raw };

  const version = event.schema_version;
  if (version !== '1.0') {
    return refuse(422, 'unsupported_version', `schema_version must be "1.0"; got ${JSON.stringify(version ?? null)}`);
  }
  for (const field of ['event_id', 'run_id', 'event_type', 'occurred_at', 'client_id', 'workspace_id', 'location_id'] as const) {
    if (typeof event[field] !== 'string' || !(event[field] as string).trim()) {
      return refuse(400, 'invalid_input', `${field} is required`);
    }
  }
  for (const field of ['event_id', 'run_id', 'client_id', 'workspace_id', 'location_id'] as const) {
    if (!isId(event[field])) return refuse(400, 'invalid_input', `${field} must be an id`);
  }
  if (!isTime(event.occurred_at)) return refuse(400, 'invalid_input', 'occurred_at must be a UTC time');
  const eventType = event.event_type as string;
  if (eventType !== 'step' && eventType !== 'card' && !EVENT_NAME.test(eventType)) {
    return refuse(400, 'invalid_input', 'event_type is not a valid event name');
  }

  // Caller-controlled ids against the verified server scope.
  if (event.client_id !== scope.companyId) {
    return refuse(403, 'scope_mismatch', 'client_id is outside the caller scope');
  }
  if (event.location_id !== scope.locationId) {
    return refuse(403, 'scope_mismatch', 'location_id is outside the run scope');
  }
  if (event.run_id !== scope.runId) {
    return refuse(403, 'scope_mismatch', 'run_id does not match the run in the path');
  }
  const workspaceOwner = queryOne<{ company_id: string | null }>(
    'SELECT company_id FROM workspaces WHERE id = ?',
    [event.workspace_id],
  );
  if (workspaceOwner && workspaceOwner.company_id && workspaceOwner.company_id !== scope.companyId) {
    return refuse(403, 'scope_mismatch', 'workspace_id belongs to another company');
  }

  let problem: string | null;
  if (eventType === 'step') problem = checkStep(event);
  else if (eventType === 'card') problem = checkCard(event);
  else problem = checkNamed(event);
  if (problem) {
    return refuse(problem.startsWith('state ') || problem.startsWith('stage ') || problem.startsWith('stage_state ') ? 422 : 400, 'invalid_input', problem);
  }

  const stored = recordFunnelEvent({ companyId: scope.companyId, locationId: scope.locationId }, event);
  if (!stored.ok) {
    const status = stored.error === 'conflict' ? 409 : stored.error === 'invalid_state' ? 422 : 400;
    return { ok: false, status, error: stored.error, detail: stored.detail };
  }

  let board: { applied: boolean; reason?: string; campaignId?: string };
  if (stored.replayed) {
    board = { applied: false, reason: 'replay' };
  } else {
    const apply = deps.applyStepEvent ?? applyStepEvent;
    try {
      const result = await apply(stored.value as unknown as FunnelStepEvent);
      board = result ? { ...result } : { applied: false, reason: 'no_result' };
    } catch {
      // A board failure never fails the event: the event stays stored and the view still reads it.
      board = { applied: false, reason: 'error' };
    }
  }

  return {
    ok: true,
    status: stored.replayed ? 200 : 201,
    event: stored.value,
    replayed: stored.replayed,
    board,
    cards: listFunnelCards(scope.runId, scope.companyId),
  };
}
