/**
 * funnel-runs.ts — F51: the Command Center data model and read model for
 * Ultimate Funnel AI. Every table it reads and writes lives in
 * src/lib/db/schema.ts and migration 193 (see DB-CHANGES.md); the approval
 * kind widening is migration 194.
 *
 * ENTRY POINTS AND WHAT THEY PRODUCE
 *   registerFunnelRun / readFunnelRun / readFunnelRunByRunId
 *     Campaign links: campaign_run_id kept distinct from funnel_epic_id and
 *     ad_job_id, the board row id `ufa-<run id>` (unique within a company),
 *     and the run's authority (`box` default, `cloud`; unknown refused).
 *   recordFunnelEvent / getFunnelEvent / listFunnelEvents
 *     The event table (step, card and named events), pruned by
 *     src/lib/jobs/db-retention.ts. A step event keeps its five optional board
 *     fields (stage, stage_state, approval_id, result_ref, origin) exactly as
 *     sent. event_id is unique within a company, so two companies with the
 *     same event id stay separate.
 *   recordObservation / clientLedger
 *     The client ledger. Only verified sources are admitted; department KPI
 *     aggregates (kpi_snapshots, recommendations) are never read here and a
 *     non-verified source is refused by code and by the table CHECK.
 *   recordDecision / getFunnelDecision / listFunnelDecisions
 *     Decision projections, written once per decision_id.
 *   recordFunnelApproval / getFunnelApproval / listRunApprovals
 *     Client-scoped approval projection (the seven frozen approval kinds).
 *   recordAlert / openAlerts
 *     Incident records: the five fixed alert kinds, state, a repeat_key that
 *     stops repeats, and first/last seen times.
 *   recordReportReceipt / listReportReceipts
 *     Report delivery receipts, one row per report revision and one per
 *     delivery_key so a repeated request cannot send twice.
 *   saveDestination / saveExperiment / pageRouting
 *     The page routing read model: the main address, the audience pages with
 *     their Convert & Flow addresses and rule sections, the default page, each
 *     page's two versions, the active test and its scope, and the destination
 *     revision an approval refers to. Skill 86's engine stays the source of
 *     truth; these tables are its client-scoped projection.
 *
 * FAILURE PATHS
 *   A missing client or location scope raises FunnelRunsError('missing_scope')
 *   before any SQL runs. A mutator returns { ok: false, error, detail } for an
 *   invalid input, an unknown authority/alert kind/state/source, or a conflict
 *   with an existing row, and writes nothing in that case. A read returns null
 *   for a record that is not in the caller's company and location scope, and
 *   raises FunnelRunsError('invalid_authority') if a stored run carries an
 *   authority value that is neither 'box' nor 'cloud'.
 *
 * Every table carries company_id and location_id and every query filters on
 * both, so one client can never read or write another client's (or another
 * location's) data. No query joins workspaces or companies, so the campaign
 * view never depends on a seeded workspace row, and no foreign key ties a
 * projection to the arrival order of another projection.
 */
import { createHash, randomUUID } from 'node:crypto';
import { queryAll, queryOne, run, transaction } from '@/lib/db';
import funnelDoors from '@/funnel-doors.json';

// ---------------------------------------------------------------------------
// Frozen vocabulary (from 86-ultimate-funnel-ai/ufa/core/contracts)
// ---------------------------------------------------------------------------

export const FUNNEL_AUTHORITIES = ['box', 'cloud'] as const;
export type FunnelAuthority = (typeof FUNNEL_AUTHORITIES)[number];
export const FUNNEL_DEFAULT_AUTHORITY: FunnelAuthority = 'box';

export const FUNNEL_WORKING_MODES = ['do_it_for_me', 'drive_it_myself'] as const;
export type FunnelWorkingMode = (typeof FUNNEL_WORKING_MODES)[number];

export const FUNNEL_ALERT_KINDS = [
  'page_error_spike',
  'tracking_stopped',
  'slow_page',
  'ad_account_disconnected',
  'integration_disconnected',
] as const;
export type FunnelAlertKind = (typeof FUNNEL_ALERT_KINDS)[number];

export const FUNNEL_ALERT_STATES = ['open', 'acknowledged', 'recovered'] as const;
export type FunnelAlertState = (typeof FUNNEL_ALERT_STATES)[number];

export const FUNNEL_APPROVAL_KINDS = [
  'plan_build',
  'paid_asset_budget',
  'publish',
  'automation_write',
  'traffic_routing',
  'paid_launch',
  'report_delivery',
] as const;
export type FunnelApprovalKind = (typeof FUNNEL_APPROVAL_KINDS)[number];

export const FUNNEL_APPROVAL_STATUSES = [
  'pending',
  'approved',
  'changes_requested',
  'revoked',
  'superseded',
  'expired',
] as const;

/** The only sources the client ledger admits. Department KPI aggregates are
 *  deliberately absent: they summarize internal work and are never the ledger. */
export const FUNNEL_LEDGER_SOURCES = ['verified_event', 'provider', 'crm', 'payment'] as const;
export type FunnelLedgerSource = (typeof FUNNEL_LEDGER_SOURCES)[number];

export const FUNNEL_DECISION_VERDICTS = ['wait', 'repair', 'keep_a', 'inconclusive', 'recommend_b'] as const;
export const FUNNEL_IDEAS = ['B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8'] as const;

/** The five optional board fields a stored step event keeps exactly as sent. */
export const FUNNEL_BOARD_FIELDS = ['stage', 'stage_state', 'approval_id', 'result_ref', 'origin'] as const;
export const FUNNEL_STAGES = ['plan', 'ads', 'pictures', 'pages', 'follow-up'] as const;
export const FUNNEL_STAGE_STATES = ['working', 'checking', 'waiting_on_owner', 'failed', 'done', 'cancelled'] as const;
export const FUNNEL_STEP_STATES = ['waiting', 'now', 'done', 'failed'] as const;
export const FUNNEL_COMMAND_OUTCOMES = ['done', 'refused'] as const;
/**
 * The doors a message can come from. The names, and the words a card shows for
 * each, are data in src/funnel-doors.json: one is a program whose name begins
 * like a model id, and scripts/qc-cc.sh check 5.1 keeps such literals out of src/lib.
 */
export const FUNNEL_ORIGIN_DOORS = Object.keys(funnelDoors) as readonly (keyof typeof funnelDoors)[];

export const FUNNEL_EXPERIMENT_STATES = [
  'none',
  'planned',
  'collecting',
  'holding',
  'closed_to_analysis',
  'awaiting_outcome_maturity',
  'awaiting_decision',
  'switching',
  'verified',
  'restored',
  'unresolved',
] as const;
export type FunnelExperimentState = (typeof FUNNEL_EXPERIMENT_STATES)[number];

/** The experiment states that still own a page's traffic: the active test. */
export const FUNNEL_ACTIVE_TEST_STATES = ['collecting', 'holding', 'switching'] as const;

export const FUNNEL_TARGET_KINDS = ['page', 'form', 'chat', 'booking'] as const;
export type FunnelTargetKind = (typeof FUNNEL_TARGET_KINDS)[number];

export const FUNNEL_SOURCE_PRECISIONS = [
  'own_answer',
  'known_contact_link',
  'ad_set',
  'ad',
  'keyword',
  'campaign',
  'visit',
  'default',
  'unknown',
] as const;
export type FunnelSourcePrecision = (typeof FUNNEL_SOURCE_PRECISIONS)[number];

export const FUNNEL_PAGE_STATES = ['draft', 'published', 'retired'] as const;
export type FunnelPageState = (typeof FUNNEL_PAGE_STATES)[number];

export const FUNNEL_RULE_SECTIONS = [
  'keyword',
  'campaign',
  'ad_group',
  'ad',
  'device',
  'dates',
  'days',
  'hours',
  'audience_tag',
] as const;

export const FUNNEL_REPORT_CHANNELS = ['email', 'telegram', 'chat', 'command_center'] as const;
export const FUNNEL_REPORT_STATUSES = ['not_sent', 'sent', 'delivered', 'failed', 'unknown'] as const;

const TAG_RE = /^[a-z][a-z0-9-]{0,39}$/;
const HTTPS_URL_RE = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?$/;
const EVENT_TYPE_RE = /^[a-z][a-z0-9_]{1,39}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DATE_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

// ---------------------------------------------------------------------------
// Scope, errors and result shapes
// ---------------------------------------------------------------------------

/** Every read and every write names the client (company) and the location. */
export interface FunnelScope {
  companyId: string;
  locationId: string;
}

export type FunnelErrorCode = 'missing_scope' | 'invalid_authority';

export class FunnelRunsError extends Error {
  readonly code: FunnelErrorCode;

  constructor(code: FunnelErrorCode, message: string) {
    super(message);
    this.name = 'FunnelRunsError';
    this.code = code;
  }
}

export type FunnelWriteError =
  | 'invalid_input'
  | 'invalid_authority'
  | 'invalid_source'
  | 'invalid_alert_kind'
  | 'invalid_state'
  | 'conflict';

export type FunnelWriteResult<T> =
  | { ok: true; value: T; replayed: boolean }
  | { ok: false; error: FunnelWriteError; detail: string };

function accept<T>(value: T, replayed = false): FunnelWriteResult<T> {
  return { ok: true, value, replayed };
}

function refuse<T>(error: FunnelWriteError, detail: string): FunnelWriteResult<T> {
  return { ok: false, error, detail };
}

function assertScope(scope: FunnelScope): FunnelScope {
  if (
    !scope ||
    typeof scope.companyId !== 'string' ||
    !scope.companyId.trim() ||
    typeof scope.locationId !== 'string' ||
    !scope.locationId.trim()
  ) {
    throw new FunnelRunsError('missing_scope', 'companyId and locationId are required for every funnel read and write');
  }
  return { companyId: scope.companyId.trim(), locationId: scope.locationId.trim() };
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text : null;
}

function inList(list: readonly string[], value: unknown): value is string {
  return typeof value === 'string' && list.includes(value);
}

/** Deterministic JSON: object keys sorted, undefined dropped. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const obj = value as Dict;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
}

function hashOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function nowIso(): string {
  return new Date().toISOString();
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

function parseOptionalText(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string' || !value.trim()) return { ok: false };
  return { ok: true, value: value.trim() };
}

function parseNonNegativeInt(value: unknown): { ok: true; value: number | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return { ok: false };
  return { ok: true, value };
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return null;
  return value;
}

// ---------------------------------------------------------------------------
// Campaign links (funnel_runs)
// ---------------------------------------------------------------------------

export interface FunnelRun {
  company_id: string;
  location_id: string;
  campaign_run_id: string;
  run_id: string;
  campaign_row_id: string;
  funnel_epic_id: string | null;
  ad_job_id: string | null;
  workspace_id: string | null;
  binding_id: string | null;
  offer_revision: number | null;
  goal: string | null;
  working_mode: FunnelWorkingMode;
  authority: FunnelAuthority;
  request_key: string;
  created_at: string;
  updated_at: string;
}

export interface RegisterFunnelRunInput {
  run_id: string;
  request_key: string;
  campaign_run_id?: string;
  funnel_epic_id?: string | null;
  ad_job_id?: string | null;
  workspace_id?: string | null;
  binding_id?: string | null;
  offer_revision?: number | null;
  goal?: string | null;
  working_mode?: string;
  /** 'box' (default, the only value phase one sends) or 'cloud'. */
  authority?: string | null;
  payload?: Dict;
}

interface FunnelRunRow {
  company_id: string;
  location_id: string;
  campaign_run_id: string;
  run_id: string;
  campaign_row_id: string;
  funnel_epic_id: string | null;
  ad_job_id: string | null;
  workspace_id: string | null;
  binding_id: string | null;
  offer_revision: number | null;
  goal: string | null;
  working_mode: string;
  authority: string | null;
  request_key: string;
  payload_sha256: string;
  payload_json: string;
  created_at: string;
  updated_at: string;
}

function normalizeAuthority(raw: unknown): FunnelAuthority {
  if (raw === undefined || raw === null || raw === '') return FUNNEL_DEFAULT_AUTHORITY;
  if (typeof raw === 'string' && (FUNNEL_AUTHORITIES as readonly string[]).includes(raw)) return raw as FunnelAuthority;
  throw new FunnelRunsError(
    'invalid_authority',
    `authority ${String(raw)} is not one of ${FUNNEL_AUTHORITIES.join(', ')}`,
  );
}

function mapRun(row: FunnelRunRow): FunnelRun {
  return {
    company_id: row.company_id,
    location_id: row.location_id,
    campaign_run_id: row.campaign_run_id,
    run_id: row.run_id,
    campaign_row_id: row.campaign_row_id,
    funnel_epic_id: row.funnel_epic_id,
    ad_job_id: row.ad_job_id,
    workspace_id: row.workspace_id,
    binding_id: row.binding_id,
    offer_revision: row.offer_revision,
    goal: row.goal,
    working_mode: row.working_mode as FunnelWorkingMode,
    authority: normalizeAuthority(row.authority),
    request_key: row.request_key,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Register one campaign run. The campaign row id is `ufa-<run id>`, unique
 * within a company; a retry with the same request_key and the same payload
 * returns the stored run, and a changed payload with the same key is a
 * conflict. A missing or empty authority reads as 'box'; any other value than
 * 'box' or 'cloud' is refused before anything is written.
 */
export function registerFunnelRun(scope: FunnelScope, input: RegisterFunnelRunInput): FunnelWriteResult<FunnelRun> {
  const s = assertScope(scope);
  if (!isDict(input)) return refuse('invalid_input', 'input must be an object');
  const runId = nonEmpty(input.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  const requestKey = nonEmpty(input.request_key);
  if (!requestKey) return refuse('invalid_input', 'request_key is required');
  const campaignRunId = nonEmpty(input.campaign_run_id) ?? runId;
  if (campaignRunId.includes(':')) return refuse('invalid_input', 'campaign_run_id cannot contain a colon');

  const rawAuthority = input.authority;
  const authorityCandidate =
    rawAuthority === undefined || rawAuthority === null || rawAuthority === '' ? FUNNEL_DEFAULT_AUTHORITY : rawAuthority;
  if (typeof authorityCandidate !== 'string' || !(FUNNEL_AUTHORITIES as readonly string[]).includes(authorityCandidate)) {
    return refuse('invalid_authority', `authority must be one of ${FUNNEL_AUTHORITIES.join(', ')}`);
  }
  const authority = authorityCandidate as FunnelAuthority;

  const workingMode = input.working_mode === undefined ? 'do_it_for_me' : input.working_mode;
  if (!inList(FUNNEL_WORKING_MODES, workingMode)) {
    return refuse('invalid_input', `working_mode must be one of ${FUNNEL_WORKING_MODES.join(', ')}`);
  }

  const offerRevision = input.offer_revision ?? null;
  if (offerRevision !== null && parsePositiveInt(offerRevision) === null) {
    return refuse('invalid_input', 'offer_revision must be a positive integer or null');
  }

  const ids: Record<string, string | null> = {};
  for (const field of ['funnel_epic_id', 'ad_job_id', 'workspace_id', 'binding_id'] as const) {
    const parsed = parseOptionalText(input[field]);
    if (!parsed.ok) return refuse('invalid_input', `${field} must be a non-empty string or null`);
    ids[field] = parsed.value;
  }
  const goal = parseOptionalText(input.goal);
  if (!goal.ok) return refuse('invalid_input', 'goal must be a non-empty string or null');
  if (goal.value !== null && goal.value.length > 300) return refuse('invalid_input', 'goal is one plain line of at most 300 characters');

  const payload = input.payload === undefined ? {} : input.payload;
  if (!isDict(payload)) return refuse('invalid_input', 'payload must be an object');

  const campaignRowId = `ufa-${runId}`;
  const payloadRecord = {
    run_id: runId,
    campaign_run_id: campaignRunId,
    campaign_row_id: campaignRowId,
    funnel_epic_id: ids.funnel_epic_id,
    ad_job_id: ids.ad_job_id,
    workspace_id: ids.workspace_id,
    binding_id: ids.binding_id,
    offer_revision: offerRevision,
    goal: goal.value,
    working_mode: workingMode,
    authority,
    payload,
  };
  const payloadJson = canonicalJson(payloadRecord);
  const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
  const now = nowIso();

  try {
    return transaction(() => {
      const byKey = queryOne<FunnelRunRow>(
        `SELECT * FROM funnel_runs WHERE company_id = ? AND request_key = ?`,
        [s.companyId, requestKey],
      );
      if (byKey) {
        if (byKey.location_id !== s.locationId) {
          return refuse<FunnelRun>('conflict', 'this request_key was used in another location');
        }
        if (byKey.payload_sha256 !== payloadHash) {
          return refuse<FunnelRun>('conflict', 'a changed payload cannot reuse an existing request_key');
        }
        return accept(mapRun(byKey), true);
      }
      const byCampaign = queryOne<FunnelRunRow>(
        `SELECT * FROM funnel_runs WHERE company_id = ? AND campaign_run_id = ?`,
        [s.companyId, campaignRunId],
      );
      if (byCampaign) {
        return refuse<FunnelRun>('conflict', `campaign ${campaignRunId} is already registered in this company`);
      }
      const byRow = queryOne<FunnelRunRow>(
        `SELECT * FROM funnel_runs WHERE company_id = ? AND campaign_row_id = ?`,
        [s.companyId, campaignRowId],
      );
      if (byRow) {
        return refuse<FunnelRun>('conflict', `campaign row ${campaignRowId} is already registered in this company`);
      }
      run(
        `INSERT INTO funnel_runs
           (company_id, location_id, campaign_run_id, run_id, campaign_row_id, funnel_epic_id, ad_job_id,
            workspace_id, binding_id, offer_revision, goal, working_mode, authority, request_key,
            payload_sha256, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          campaignRunId,
          runId,
          campaignRowId,
          ids.funnel_epic_id,
          ids.ad_job_id,
          ids.workspace_id,
          ids.binding_id,
          offerRevision,
          goal.value,
          workingMode,
          authority,
          requestKey,
          payloadHash,
          payloadJson,
          now,
          now,
        ],
      );
      const row = queryOne<FunnelRunRow>(
        `SELECT * FROM funnel_runs WHERE company_id = ? AND campaign_run_id = ?`,
        [s.companyId, campaignRunId],
      )!;
      return accept(mapRun(row), false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'campaign link conflicts with an existing row');
    throw err;
  }
}

/** Read a campaign link by its campaign_run_id, inside the caller's scope. */
export function readFunnelRun(scope: FunnelScope, campaignRunId: string): FunnelRun | null {
  const s = assertScope(scope);
  const id = nonEmpty(campaignRunId);
  if (!id) return null;
  const row = queryOne<FunnelRunRow>(
    `SELECT * FROM funnel_runs WHERE company_id = ? AND location_id = ? AND campaign_run_id = ?`,
    [s.companyId, s.locationId, id],
  );
  return row ? mapRun(row) : null;
}

/** Read a campaign link by the engine's run_id, inside the caller's scope. */
export function readFunnelRunByRunId(scope: FunnelScope, runId: string): FunnelRun | null {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return null;
  const row = queryOne<FunnelRunRow>(
    `SELECT * FROM funnel_runs WHERE company_id = ? AND location_id = ? AND run_id = ?`,
    [s.companyId, s.locationId, id],
  );
  return row ? mapRun(row) : null;
}

// ---------------------------------------------------------------------------
// Event log (funnel_events)
// ---------------------------------------------------------------------------

export type FunnelEvent = Dict & {
  event_id: string;
  run_id: string;
  event_type: string;
  occurred_at: string;
};

interface FunnelEventRow {
  seq: number;
  company_id: string;
  location_id: string;
  event_id: string;
  run_id: string;
  event_type: string;
  occurred_at: string;
  created_at: string;
  step: string | null;
  state: string | null;
  line: string | null;
  command_id: string | null;
  command_outcome: string | null;
  stage: string | null;
  stage_state: string | null;
  approval_id: string | null;
  result_ref: string | null;
  origin: string | null;
  payload_sha256: string;
  payload_json: string;
}

function validateOrigin(origin: unknown): string | null {
  if (origin === undefined || origin === null) return null;
  if (!isDict(origin)) return 'origin must be an object';
  if (!inList(FUNNEL_ORIGIN_DOORS, origin.door)) return `origin.door must be one of ${FUNNEL_ORIGIN_DOORS.join(', ')}`;
  for (const key of Object.keys(origin)) {
    if (key !== 'door' && key !== 'ref') return `origin has an unknown field ${key}`;
  }
  if (origin.ref !== undefined && (typeof origin.ref !== 'string' || !origin.ref || /\s/.test(origin.ref))) {
    return 'origin.ref must be one non-empty token with no spaces';
  }
  return null;
}

function mapEventRow(row: FunnelEventRow): FunnelEvent {
  const payload = JSON.parse(row.payload_json) as Dict;
  const out: Dict = { ...payload };
  if (row.stage !== null) out.stage = row.stage;
  if (row.stage_state !== null) out.stage_state = row.stage_state;
  if (row.approval_id !== null) out.approval_id = row.approval_id;
  if (row.result_ref !== null) out.result_ref = row.result_ref;
  if (row.origin !== null) out.origin = JSON.parse(row.origin) as unknown;
  return out as FunnelEvent;
}

/**
 * Store one step, card or named event once. The same event_id within a company
 * with the same content is a replay; changed content for the same event_id is
 * a conflict. A different company may use the same event_id: the unique key is
 * (company_id, event_id). A step event keeps its five optional board fields
 * and the origin exactly as sent, both in their own columns and in payload_json.
 */
export function recordFunnelEvent(scope: FunnelScope, event: Dict): FunnelWriteResult<FunnelEvent> {
  const s = assertScope(scope);
  if (!isDict(event)) return refuse('invalid_input', 'event must be an object');
  const eventId = nonEmpty(event.event_id);
  if (!eventId) return refuse('invalid_input', 'event_id is required');
  const runId = nonEmpty(event.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  const eventType = nonEmpty(event.event_type);
  if (!eventType || !EVENT_TYPE_RE.test(eventType)) return refuse('invalid_input', 'event_type is not a valid event name');
  const occurredAt = nonEmpty(event.occurred_at);
  if (!occurredAt) return refuse('invalid_input', 'occurred_at is required');

  const isStep = eventType === 'step';
  let step: string | null = null;
  let state: string | null = null;
  let line: string | null = null;
  let commandId: string | null = null;
  let commandOutcome: string | null = null;
  let stage: string | null = null;
  let stageState: string | null = null;
  let approvalId: string | null = null;
  let resultRef: string | null = null;
  let originJson: string | null = null;

  if (isStep) {
    step = nonEmpty(event.step);
    if (!step) return refuse('invalid_input', 'a step event needs step');
    if (!inList(FUNNEL_STEP_STATES, event.state)) {
      return refuse('invalid_state', `a step event state must be one of ${FUNNEL_STEP_STATES.join(', ')}`);
    }
    state = event.state;
    line = nonEmpty(event.line);
    if (!line) return refuse('invalid_input', 'a step event needs line');
    if (line.length > 300) return refuse('invalid_input', 'line must be one plain line of at most 300 characters');

    if ((event.command_id === undefined) !== (event.command_outcome === undefined)) {
      return refuse('invalid_input', 'command_id and command_outcome travel together');
    }
    if (event.command_id !== undefined) {
      commandId = nonEmpty(event.command_id);
      if (!commandId) return refuse('invalid_input', 'command_id must be a non-empty string');
      if (!inList(FUNNEL_COMMAND_OUTCOMES, event.command_outcome)) {
        return refuse('invalid_state', `command_outcome must be one of ${FUNNEL_COMMAND_OUTCOMES.join(', ')}`);
      }
      commandOutcome = event.command_outcome;
    }
    if (event.stage !== undefined && event.stage !== null) {
      if (!inList(FUNNEL_STAGES, event.stage)) {
        return refuse('invalid_state', `stage must be one of ${FUNNEL_STAGES.join(', ')}`);
      }
      stage = event.stage;
    }
    if (event.stage_state !== undefined && event.stage_state !== null) {
      if (!inList(FUNNEL_STAGE_STATES, event.stage_state)) {
        return refuse('invalid_state', `stage_state must be one of ${FUNNEL_STAGE_STATES.join(', ')}`);
      }
      stageState = event.stage_state;
    }
    if (event.approval_id !== undefined && event.approval_id !== null) {
      approvalId = nonEmpty(event.approval_id);
      if (!approvalId) return refuse('invalid_input', 'approval_id must be a non-empty string');
    }
    if (event.result_ref !== undefined && event.result_ref !== null) {
      resultRef = nonEmpty(event.result_ref);
      if (!resultRef) return refuse('invalid_input', 'result_ref must be a non-empty string');
    }
    const originProblem = validateOrigin(event.origin);
    if (originProblem) return refuse('invalid_input', originProblem);
    if (event.origin !== undefined && event.origin !== null) {
      // JSON stringify preserves the object exactly as sent.
      originJson = JSON.stringify(event.origin);
    }
  }

  const payloadJson = JSON.stringify(event);
  const payloadHash = hashOf(event);
  const now = nowIso();

  try {
    return transaction(() => {
      const existing = queryOne<FunnelEventRow>(
        `SELECT * FROM funnel_events WHERE company_id = ? AND event_id = ?`,
        [s.companyId, eventId],
      );
      if (existing) {
        if (existing.location_id !== s.locationId) {
          return refuse<FunnelEvent>('conflict', 'this event_id was stored for another location of this company');
        }
        if (existing.payload_sha256 !== payloadHash) {
          return refuse<FunnelEvent>('conflict', 'an event_id cannot be stored again with different content');
        }
        return accept(mapEventRow(existing), true);
      }
      run(
        `INSERT INTO funnel_events
           (company_id, location_id, event_id, run_id, event_type, occurred_at, created_at, step, state, line,
            command_id, command_outcome, stage, stage_state, approval_id, result_ref, origin, payload_sha256, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          eventId,
          runId,
          eventType,
          occurredAt,
          now,
          step,
          state,
          line,
          commandId,
          commandOutcome,
          stage,
          stageState,
          approvalId,
          resultRef,
          originJson,
          payloadHash,
          payloadJson,
        ],
      );
      const row = queryOne<FunnelEventRow>(
        `SELECT * FROM funnel_events WHERE company_id = ? AND event_id = ?`,
        [s.companyId, eventId],
      )!;
      return accept(mapEventRow(row), false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'event conflicts with an existing row');
    throw err;
  }
}

/** One stored event, inside the caller's company and location scope. */
export function getFunnelEvent(scope: FunnelScope, eventId: string): FunnelEvent | null {
  const s = assertScope(scope);
  const id = nonEmpty(eventId);
  if (!id) return null;
  const row = queryOne<FunnelEventRow>(
    `SELECT * FROM funnel_events WHERE company_id = ? AND location_id = ? AND event_id = ?`,
    [s.companyId, s.locationId, id],
  );
  return row ? mapEventRow(row) : null;
}

/**
 * The run's stored events in the order they were stored. With `after` given,
 * only the events stored after that event; an unknown `after` id returns all.
 */
export function listFunnelEvents(
  scope: FunnelScope,
  runId: string,
  options: { after?: string | null } = {},
): FunnelEvent[] {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return [];
  const rows = queryAll<FunnelEventRow>(
    `SELECT * FROM funnel_events
      WHERE company_id = ? AND location_id = ? AND run_id = ?
      ORDER BY seq ASC`,
    [s.companyId, s.locationId, id],
  );
  const after = nonEmpty(options.after ?? null);
  if (!after) return rows.map(mapEventRow);
  const anchor = rows.find((row) => row.event_id === after);
  if (!anchor) return rows.map(mapEventRow);
  return rows.filter((row) => row.seq > anchor.seq).map(mapEventRow);
}

// ---------------------------------------------------------------------------
// Client ledger observations (funnel_observations)
// ---------------------------------------------------------------------------

export interface FunnelFigure {
  name: string;
  value: number | null;
  count: number | null;
  denominator: number | null;
  currency: string | null;
  source: FunnelLedgerSource;
  note: string | null;
}

export interface RecordObservationInput {
  run_id: string;
  name: string;
  source: string;
  value?: number | null;
  count?: number | null;
  denominator?: number | null;
  currency?: string | null;
  note?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  observed_at?: string | null;
}

interface FunnelObservationRow {
  observation_id: string;
  company_id: string;
  location_id: string;
  run_id: string;
  name: string;
  value: number | null;
  count: number | null;
  denominator: number | null;
  currency: string | null;
  source: string;
  note: string | null;
  period_start: string;
  period_end: string;
  observed_at: string;
}

function mapObservation(row: FunnelObservationRow): FunnelFigure {
  return {
    name: row.name,
    value: row.value,
    count: row.count,
    denominator: row.denominator,
    currency: row.currency,
    source: row.source as FunnelLedgerSource,
    note: row.note,
  };
}

/**
 * Store one client ledger observation. Only FUNNEL_LEDGER_SOURCES are admitted;
 * a department KPI aggregate source is refused by code and by the table CHECK.
 * The unique key (run, name, period, source) keeps one row per measure: an
 * identical re-record is a replay and a changed value corrects that row.
 */
export function recordObservation(scope: FunnelScope, input: RecordObservationInput): FunnelWriteResult<FunnelFigure> {
  const s = assertScope(scope);
  if (!isDict(input)) return refuse('invalid_input', 'input must be an object');
  const runId = nonEmpty(input.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  const name = nonEmpty(input.name);
  if (!name) return refuse('invalid_input', 'name is required');
  if (!inList(FUNNEL_LEDGER_SOURCES, input.source)) {
    return refuse('invalid_source', `source must be one of ${FUNNEL_LEDGER_SOURCES.join(', ')}`);
  }
  const source = input.source as FunnelLedgerSource;

  const value = input.value ?? null;
  if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
    return refuse('invalid_input', 'value must be a finite number or null');
  }
  const count = parseNonNegativeInt(input.count);
  if (!count.ok) return refuse('invalid_input', 'count must be a non-negative integer or null');
  const denominator = parseNonNegativeInt(input.denominator);
  if (!denominator.ok) return refuse('invalid_input', 'denominator must be a non-negative integer or null');
  const currency = input.currency ?? null;
  if (currency !== null && (typeof currency !== 'string' || !CURRENCY_RE.test(currency))) {
    return refuse('invalid_input', 'currency must be a three-letter ISO code or null');
  }
  const note = parseOptionalText(input.note);
  if (!note.ok) return refuse('invalid_input', 'note must be a non-empty string or null');
  const periodStart = typeof input.period_start === 'string' ? input.period_start.trim() : '';
  const periodEnd = typeof input.period_end === 'string' ? input.period_end.trim() : '';
  const observedAt = nonEmpty(input.observed_at) ?? nowIso();
  const now = nowIso();

  try {
    return transaction(() => {
      const existing = queryOne<FunnelObservationRow>(
        `SELECT * FROM funnel_observations
          WHERE company_id = ? AND location_id = ? AND run_id = ? AND name = ?
            AND period_start = ? AND period_end = ? AND source = ?`,
        [s.companyId, s.locationId, runId, name, periodStart, periodEnd, source],
      );
      if (existing) {
        const same =
          existing.value === value &&
          existing.count === count.value &&
          existing.denominator === denominator.value &&
          existing.currency === currency &&
          existing.note === note.value &&
          existing.observed_at === observedAt;
        if (same) return accept(mapObservation(existing), true);
        run(
          `UPDATE funnel_observations
              SET value = ?, count = ?, denominator = ?, currency = ?, note = ?, observed_at = ?
            WHERE company_id = ? AND observation_id = ?`,
          [value, count.value, denominator.value, currency, note.value, observedAt, s.companyId, existing.observation_id],
        );
        const updated = queryOne<FunnelObservationRow>(
          `SELECT * FROM funnel_observations WHERE company_id = ? AND observation_id = ?`,
          [s.companyId, existing.observation_id],
        )!;
        return accept(mapObservation(updated), false);
      }
      const observationId = randomUUID();
      run(
        `INSERT INTO funnel_observations
           (company_id, location_id, observation_id, run_id, name, value, count, denominator, currency, source, note,
            period_start, period_end, observed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          observationId,
          runId,
          name,
          value,
          count.value,
          denominator.value,
          currency,
          source,
          note.value,
          periodStart,
          periodEnd,
          observedAt,
          now,
        ],
      );
      const row = queryOne<FunnelObservationRow>(
        `SELECT * FROM funnel_observations WHERE company_id = ? AND observation_id = ?`,
        [s.companyId, observationId],
      )!;
      return accept(mapObservation(row), false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'observation conflicts with an existing row');
    throw err;
  }
}

/**
 * The client ledger for one run: verified observations only. This reads
 * funnel_observations and nothing else — department KPI aggregates in
 * kpi_snapshots and recommendations are never the client ledger.
 */
export function clientLedger(scope: FunnelScope, runId: string): FunnelFigure[] {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return [];
  const rows = queryAll<FunnelObservationRow>(
    `SELECT * FROM funnel_observations
      WHERE company_id = ? AND location_id = ? AND run_id = ?
      ORDER BY name ASC, observed_at ASC`,
    [s.companyId, s.locationId, id],
  );
  return rows.map(mapObservation);
}

// ---------------------------------------------------------------------------
// Decision projections (funnel_decisions)
// ---------------------------------------------------------------------------

export type FunnelDecision = Dict & {
  decision_id: string;
  run_id: string;
  experiment_id: string;
  page_key: string;
  verdict: string;
};

interface FunnelDecisionRow {
  company_id: string;
  location_id: string;
  decision_id: string;
  run_id: string;
  experiment_id: string;
  page_key: string;
  idea: string;
  verdict: string;
  payload_sha256: string;
  payload_json: string;
}

function mapDecisionRow(row: FunnelDecisionRow): FunnelDecision {
  return JSON.parse(row.payload_json) as FunnelDecision;
}

/** Store one Decision once (F44's decision shape). Written once per decision_id. */
export function recordDecision(scope: FunnelScope, decision: Dict): FunnelWriteResult<FunnelDecision> {
  const s = assertScope(scope);
  if (!isDict(decision)) return refuse('invalid_input', 'decision must be an object');
  const decisionId = nonEmpty(decision.decision_id);
  if (!decisionId) return refuse('invalid_input', 'decision_id is required');
  const runId = nonEmpty(decision.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  const experimentId = nonEmpty(decision.experiment_id);
  if (!experimentId) return refuse('invalid_input', 'experiment_id is required');
  const pageKey = nonEmpty(decision.page_key);
  if (!pageKey) return refuse('invalid_input', 'page_key is required');
  if (!inList(FUNNEL_IDEAS, decision.idea)) {
    return refuse('invalid_input', `idea must be one of ${FUNNEL_IDEAS.join(', ')}`);
  }
  if (!inList(FUNNEL_DECISION_VERDICTS, decision.verdict)) {
    return refuse('invalid_state', `verdict must be one of ${FUNNEL_DECISION_VERDICTS.join(', ')}`);
  }
  const payloadJson = JSON.stringify(decision);
  const payloadHash = hashOf(decision);
  const now = nowIso();
  const numberVerdict = decision.number_verdict === undefined || decision.number_verdict === null
    ? null
    : JSON.stringify(decision.number_verdict);

  try {
    return transaction(() => {
      const existing = queryOne<FunnelDecisionRow>(
        `SELECT * FROM funnel_decisions WHERE company_id = ? AND decision_id = ?`,
        [s.companyId, decisionId],
      );
      if (existing) {
        if (existing.location_id !== s.locationId) {
          return refuse<FunnelDecision>('conflict', 'this decision_id belongs to another location of this company');
        }
        if (existing.payload_sha256 !== payloadHash) {
          return refuse<FunnelDecision>('conflict', 'a decision is written once; changed content is a conflict');
        }
        return accept(mapDecisionRow(existing), true);
      }
      run(
        `INSERT INTO funnel_decisions
           (company_id, location_id, decision_id, run_id, experiment_id, page_key, idea, verdict,
            number_verdict_json, reason, cutoff, decided_at, evidence, payload_sha256, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          decisionId,
          runId,
          experimentId,
          pageKey,
          decision.idea as string,
          decision.verdict as string,
          numberVerdict,
          typeof decision.reason === 'string' ? decision.reason : null,
          typeof decision.cutoff === 'string' ? decision.cutoff : null,
          typeof decision.decided_at === 'string' ? decision.decided_at : null,
          typeof decision.evidence === 'string' ? decision.evidence : null,
          payloadHash,
          payloadJson,
          now,
          now,
        ],
      );
      const row = queryOne<FunnelDecisionRow>(
        `SELECT * FROM funnel_decisions WHERE company_id = ? AND decision_id = ?`,
        [s.companyId, decisionId],
      )!;
      return accept(mapDecisionRow(row), false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'decision conflicts with an existing row');
    throw err;
  }
}

export function getFunnelDecision(scope: FunnelScope, decisionId: string): FunnelDecision | null {
  const s = assertScope(scope);
  const id = nonEmpty(decisionId);
  if (!id) return null;
  const row = queryOne<FunnelDecisionRow>(
    `SELECT * FROM funnel_decisions WHERE company_id = ? AND location_id = ? AND decision_id = ?`,
    [s.companyId, s.locationId, id],
  );
  return row ? mapDecisionRow(row) : null;
}

export function listFunnelDecisions(scope: FunnelScope, runId: string): FunnelDecision[] {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return [];
  return queryAll<FunnelDecisionRow>(
    `SELECT * FROM funnel_decisions
      WHERE company_id = ? AND location_id = ? AND run_id = ?
      ORDER BY decided_at ASC, decision_id ASC`,
    [s.companyId, s.locationId, id],
  ).map(mapDecisionRow);
}

// ---------------------------------------------------------------------------
// Approval projection (funnel_approvals)
// ---------------------------------------------------------------------------

export type FunnelApproval = Dict & {
  approval_id: string;
  run_id: string;
  location_id: string;
  status: string;
};

interface FunnelApprovalRow {
  company_id: string;
  location_id: string;
  approval_id: string;
  run_id: string;
  kind: string;
  status: string;
  request_json: string;
  decided_by_json: string | null;
  decided_at: string | null;
  decided_in: string | null;
  revision: number;
  payload_sha256: string;
  payload_json: string;
}

function mapApprovalRow(row: FunnelApprovalRow): FunnelApproval {
  return JSON.parse(row.payload_json) as FunnelApproval;
}

/**
 * Store or update the client-scoped projection of one owner approval (the
 * frozen approval shape). A changed state advances the row's revision; the
 * same content is a replay.
 */
export function recordFunnelApproval(scope: FunnelScope, approval: Dict): FunnelWriteResult<FunnelApproval> {
  const s = assertScope(scope);
  if (!isDict(approval)) return refuse('invalid_input', 'approval must be an object');
  const approvalId = nonEmpty(approval.approval_id);
  if (!approvalId) return refuse('invalid_input', 'approval_id is required');
  const runId = nonEmpty(approval.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  if (approval.client_id !== undefined && approval.client_id !== s.companyId) {
    return refuse('invalid_input', 'approval client_id must match the caller company scope');
  }
  if (approval.location_id !== s.locationId) {
    return refuse('invalid_input', 'approval location_id must match the caller location scope');
  }
  const request = approval.request;
  if (!isDict(request)) return refuse('invalid_input', 'approval.request must be an object');
  if (!inList(FUNNEL_APPROVAL_KINDS, request.kind)) {
    return refuse('invalid_input', `approval.request.kind must be one of ${FUNNEL_APPROVAL_KINDS.join(', ')}`);
  }
  const requestKind = request.kind;
  if (!inList(FUNNEL_APPROVAL_STATUSES, approval.status)) {
    return refuse('invalid_state', `approval status must be one of ${FUNNEL_APPROVAL_STATUSES.join(', ')}`);
  }
  const decidedIn = approval.decided_in ?? null;
  if (decidedIn !== null && !inList(['chat', 'command_center', 'terminal', 'app'], decidedIn)) {
    return refuse('invalid_input', 'decided_in must be chat, command_center, terminal, app or null');
  }
  const payloadJson = JSON.stringify(approval);
  const payloadHash = hashOf(approval);
  const decidedByJson =
    approval.decided_by === undefined || approval.decided_by === null ? null : JSON.stringify(approval.decided_by);
  const now = nowIso();

  try {
    return transaction(() => {
      const existing = queryOne<FunnelApprovalRow>(
        `SELECT * FROM funnel_approvals WHERE company_id = ? AND approval_id = ?`,
        [s.companyId, approvalId],
      );
      if (existing) {
        if (existing.location_id !== s.locationId) {
          return refuse<FunnelApproval>('conflict', 'this approval_id belongs to another location of this company');
        }
        if (existing.payload_sha256 === payloadHash) return accept(mapApprovalRow(existing), true);
        if (existing.run_id !== runId) {
          return refuse<FunnelApproval>('conflict', 'an approval_id cannot move to another run');
        }
        // A late replay of an earlier state cannot move a decided approval back.
        const terminal = ['approved', 'revoked', 'superseded', 'expired'];
        if (
          existing.status !== approval.status &&
          ((approval.status as string) === 'pending' ||
            ((approval.status as string) === 'changes_requested' && terminal.includes(existing.status)))
        ) {
          return accept(mapApprovalRow(existing), true);
        }
        run(
          `UPDATE funnel_approvals
              SET kind = ?, status = ?, request_json = ?, decided_by_json = ?, decided_at = ?, decided_in = ?,
                  revision = ?, payload_sha256 = ?, payload_json = ?, updated_at = ?
            WHERE company_id = ? AND approval_id = ?`,
          [
            requestKind,
            approval.status as string,
            JSON.stringify(request),
            decidedByJson,
            typeof approval.decided_at === 'string' ? approval.decided_at : null,
            decidedIn as string | null,
            existing.revision + 1,
            payloadHash,
            payloadJson,
            now,
            s.companyId,
            approvalId,
          ],
        );
        const updated = queryOne<FunnelApprovalRow>(
          `SELECT * FROM funnel_approvals WHERE company_id = ? AND approval_id = ?`,
          [s.companyId, approvalId],
        )!;
        return accept(mapApprovalRow(updated), false);
      }
      run(
        `INSERT INTO funnel_approvals
           (company_id, location_id, approval_id, run_id, kind, status, request_json, decided_by_json, decided_at,
            decided_in, revision, payload_sha256, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          approvalId,
          runId,
          requestKind,
          approval.status as string,
          JSON.stringify(request),
          decidedByJson,
          typeof approval.decided_at === 'string' ? approval.decided_at : null,
          decidedIn as string | null,
          payloadHash,
          payloadJson,
          now,
          now,
        ],
      );
      const row = queryOne<FunnelApprovalRow>(
        `SELECT * FROM funnel_approvals WHERE company_id = ? AND approval_id = ?`,
        [s.companyId, approvalId],
      )!;
      return accept(mapApprovalRow(row), false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'approval conflicts with an existing row');
    throw err;
  }
}

export function getFunnelApproval(scope: FunnelScope, approvalId: string): FunnelApproval | null {
  const s = assertScope(scope);
  const id = nonEmpty(approvalId);
  if (!id) return null;
  const row = queryOne<FunnelApprovalRow>(
    `SELECT * FROM funnel_approvals WHERE company_id = ? AND location_id = ? AND approval_id = ?`,
    [s.companyId, s.locationId, id],
  );
  return row ? mapApprovalRow(row) : null;
}

export function listRunApprovals(scope: FunnelScope, runId: string): FunnelApproval[] {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return [];
  return queryAll<FunnelApprovalRow>(
    `SELECT * FROM funnel_approvals
      WHERE company_id = ? AND location_id = ? AND run_id = ?
      ORDER BY created_at ASC, approval_id ASC`,
    [s.companyId, s.locationId, id],
  ).map(mapApprovalRow);
}

// ---------------------------------------------------------------------------
// Incident records (funnel_incidents / alerts)
// ---------------------------------------------------------------------------

export interface FunnelAlert {
  alert_kind: FunnelAlertKind;
  page_key: string | null;
  state: FunnelAlertState;
  repeat_key: string;
  first_seen_at: string;
  last_seen_at: string;
  line: string;
}

export interface RecordAlertInput {
  alert_kind: string;
  run_id: string;
  state: string;
  repeat_key: string;
  first_seen_at: string;
  last_seen_at: string;
  line: string;
  page_key?: string | null;
}

interface FunnelIncidentRow {
  company_id: string;
  location_id: string;
  incident_id: string;
  run_id: string;
  alert_kind: string;
  page_key: string | null;
  state: string;
  repeat_key: string;
  first_seen_at: string;
  last_seen_at: string;
  line: string;
}

function mapAlert(row: FunnelIncidentRow): FunnelAlert {
  return {
    alert_kind: row.alert_kind as FunnelAlertKind,
    page_key: row.page_key,
    state: row.state as FunnelAlertState,
    repeat_key: row.repeat_key,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    line: row.line,
  };
}

/**
 * Record an incident/alert. The fixed alert kinds and states are enforced. A
 * repeat_key identifies the same incident inside a company: a repeat updates
 * the state and last-seen time (first-seen time is the earliest seen), so a
 * repeat can never create a second row. A repeat_key that arrives with a
 * different kind, page or run is a conflict.
 */
export function recordAlert(scope: FunnelScope, input: RecordAlertInput): FunnelWriteResult<FunnelAlert> {
  const s = assertScope(scope);
  if (!isDict(input)) return refuse('invalid_input', 'input must be an object');
  if (!inList(FUNNEL_ALERT_KINDS, input.alert_kind)) {
    return refuse('invalid_alert_kind', `alert_kind must be one of ${FUNNEL_ALERT_KINDS.join(', ')}`);
  }
  if (!inList(FUNNEL_ALERT_STATES, input.state)) {
    return refuse('invalid_state', `state must be one of ${FUNNEL_ALERT_STATES.join(', ')}`);
  }
  const runId = nonEmpty(input.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  const repeatKey = nonEmpty(input.repeat_key);
  if (!repeatKey) return refuse('invalid_input', 'repeat_key is required');
  const firstSeenAt = nonEmpty(input.first_seen_at);
  const lastSeenAt = nonEmpty(input.last_seen_at);
  if (!firstSeenAt || !lastSeenAt) return refuse('invalid_input', 'first_seen_at and last_seen_at are required');
  const line = nonEmpty(input.line);
  if (!line) return refuse('invalid_input', 'line is required');
  if (line.length > 300) return refuse('invalid_input', 'line must be one plain line of at most 300 characters');
  const pageKey = parseOptionalText(input.page_key);
  if (!pageKey.ok) return refuse('invalid_input', 'page_key must be a non-empty string or null');

  try {
    return transaction(() => {
      const existing = queryOne<FunnelIncidentRow>(
        `SELECT * FROM funnel_incidents WHERE company_id = ? AND repeat_key = ?`,
        [s.companyId, repeatKey],
      );
      if (existing) {
        if (
          existing.location_id !== s.locationId ||
          existing.alert_kind !== input.alert_kind ||
          existing.run_id !== runId ||
          (existing.page_key ?? null) !== pageKey.value
        ) {
          return refuse<FunnelAlert>('conflict', 'this repeat_key already belongs to another incident');
        }
        const first = firstSeenAt < existing.first_seen_at ? firstSeenAt : existing.first_seen_at;
        const last = lastSeenAt > existing.last_seen_at ? lastSeenAt : existing.last_seen_at;
        if (
          existing.state === input.state &&
          existing.first_seen_at === first &&
          existing.last_seen_at === last &&
          existing.line === line
        ) {
          return accept(mapAlert(existing), true);
        }
        run(
          `UPDATE funnel_incidents
              SET state = ?, first_seen_at = ?, last_seen_at = ?, line = ?, updated_at = ?
            WHERE company_id = ? AND incident_id = ?`,
          [input.state, first, last, line, nowIso(), s.companyId, existing.incident_id],
        );
        const updated = queryOne<FunnelIncidentRow>(
          `SELECT * FROM funnel_incidents WHERE company_id = ? AND incident_id = ?`,
          [s.companyId, existing.incident_id],
        )!;
        return accept(mapAlert(updated), false);
      }
      const incidentId = randomUUID();
      const now = nowIso();
      run(
        `INSERT INTO funnel_incidents
           (company_id, location_id, incident_id, run_id, alert_kind, page_key, state, repeat_key,
            first_seen_at, last_seen_at, line, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          incidentId,
          runId,
          input.alert_kind,
          pageKey.value,
          input.state,
          repeatKey,
          firstSeenAt,
          lastSeenAt,
          line,
          now,
          now,
        ],
      );
      const row = queryOne<FunnelIncidentRow>(
        `SELECT * FROM funnel_incidents WHERE company_id = ? AND incident_id = ?`,
        [s.companyId, incidentId],
      )!;
      return accept(mapAlert(row), false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'repeat_key conflicts with an existing incident');
    throw err;
  }
}

/** The run's open and acknowledged alerts, newest seen first (never recovered). */
export function openAlerts(scope: FunnelScope, runId: string): FunnelAlert[] {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return [];
  return queryAll<FunnelIncidentRow>(
    `SELECT * FROM funnel_incidents
      WHERE company_id = ? AND location_id = ? AND run_id = ? AND state IN ('open', 'acknowledged')
      ORDER BY last_seen_at DESC, incident_id ASC`,
    [s.companyId, s.locationId, id],
  ).map(mapAlert);
}

// ---------------------------------------------------------------------------
// Report receipts (funnel_report_receipts)
// ---------------------------------------------------------------------------

export type FunnelReportReceipt = Dict & {
  report_id: string;
  channel: string;
  delivery_key: string;
  provider_status: string;
};

interface FunnelReportRow {
  company_id: string;
  location_id: string;
  report_id: string;
  revision: number;
  run_id: string | null;
  period_start: string;
  period_end: string;
  channel: string;
  recipient_ref: string;
  delivery_key: string;
  provider_status: string;
  text_file: string;
  corrects_report_id: string | null;
  payload_sha256: string;
  payload_json: string;
}

function mapReportRow(row: FunnelReportRow): FunnelReportReceipt {
  return JSON.parse(row.payload_json) as FunnelReportReceipt;
}

/**
 * Store one report receipt (F49's report shape). One row per (report_id,
 * revision). The delivery_key is unique within a company, so a repeated send
 * request can never create a second delivery row; the same revision with only
 * a changed provider_status updates that delivery's status, while any other
 * change to the same revision is a conflict.
 */
export function recordReportReceipt(scope: FunnelScope, receipt: Dict): FunnelWriteResult<FunnelReportReceipt> {
  const s = assertScope(scope);
  if (!isDict(receipt)) return refuse('invalid_input', 'receipt must be an object');
  const reportId = nonEmpty(receipt.report_id);
  if (!reportId) return refuse('invalid_input', 'report_id is required');
  const revision = receipt.revision === undefined ? 1 : parsePositiveInt(receipt.revision);
  if (revision === null) return refuse('invalid_input', 'revision must be a positive integer');
  if (!isDict(receipt.period)) return refuse('invalid_input', 'period {start, end} is required');
  const periodStart = nonEmpty(receipt.period.start);
  const periodEnd = nonEmpty(receipt.period.end);
  if (!periodStart || !periodEnd) return refuse('invalid_input', 'period.start and period.end are required');
  if (!inList(FUNNEL_REPORT_CHANNELS, receipt.channel)) {
    return refuse('invalid_input', `channel must be one of ${FUNNEL_REPORT_CHANNELS.join(', ')}`);
  }
  if (!inList(FUNNEL_REPORT_STATUSES, receipt.provider_status)) {
    return refuse('invalid_state', `provider_status must be one of ${FUNNEL_REPORT_STATUSES.join(', ')}`);
  }
  const recipientRef = nonEmpty(receipt.recipient_ref);
  if (!recipientRef) return refuse('invalid_input', 'recipient_ref is required');
  const deliveryKey = nonEmpty(receipt.delivery_key);
  if (!deliveryKey) return refuse('invalid_input', 'delivery_key is required');
  const textFile = nonEmpty(receipt.text_file);
  if (!textFile) return refuse('invalid_input', 'text_file is required');
  const runId = parseOptionalText(receipt.run_id);
  if (!runId.ok) return refuse('invalid_input', 'run_id must be a non-empty string or null');
  const corrects = parseOptionalText(receipt.corrects_report_id);
  if (!corrects.ok) return refuse('invalid_input', 'corrects_report_id must be a non-empty string or null');

  const payloadJson = JSON.stringify(receipt);
  const contentHash = hashOf({ ...receipt, provider_status: undefined });
  const now = nowIso();

  try {
    return transaction(() => {
      const existing = queryOne<FunnelReportRow>(
        `SELECT * FROM funnel_report_receipts WHERE company_id = ? AND report_id = ? AND revision = ?`,
        [s.companyId, reportId, revision],
      );
      if (existing) {
        if (existing.location_id !== s.locationId) {
          return refuse<FunnelReportReceipt>('conflict', 'this report revision belongs to another location of this company');
        }
        if (existing.payload_sha256 !== contentHash) {
          return refuse<FunnelReportReceipt>('conflict', 'this report revision is written once; changed content is a conflict');
        }
        if (existing.provider_status === receipt.provider_status) return accept(mapReportRow(existing), true);
        // A late replay of an earlier delivery state never moves it backwards.
        const progress = ['not_sent', 'sent', 'delivered'];
        const from = progress.indexOf(existing.provider_status);
        const to = progress.indexOf(receipt.provider_status as string);
        if (from >= 0 && to >= 0 && to < from) return accept(mapReportRow(existing), true);
        run(
          `UPDATE funnel_report_receipts SET provider_status = ?, payload_json = ?, updated_at = ?
            WHERE company_id = ? AND report_id = ? AND revision = ?`,
          [receipt.provider_status as string, payloadJson, now, s.companyId, reportId, revision],
        );
        const updated = queryOne<FunnelReportRow>(
          `SELECT * FROM funnel_report_receipts WHERE company_id = ? AND report_id = ? AND revision = ?`,
          [s.companyId, reportId, revision],
        )!;
        return accept(mapReportRow(updated), false);
      }
      const byDelivery = queryOne<FunnelReportRow>(
        `SELECT * FROM funnel_report_receipts WHERE company_id = ? AND delivery_key = ?`,
        [s.companyId, deliveryKey],
      );
      if (byDelivery) {
        return refuse<FunnelReportReceipt>('conflict', 'this delivery_key already belongs to another report receipt');
      }
      run(
        `INSERT INTO funnel_report_receipts
           (company_id, location_id, report_id, revision, run_id, period_start, period_end, cutoff, timezone,
            channel, recipient_ref, delivery_key, provider_status, text_file, corrects_report_id,
            payload_sha256, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          reportId,
          revision,
          runId.value,
          periodStart,
          periodEnd,
          typeof receipt.cutoff === 'string' ? receipt.cutoff : null,
          typeof receipt.timezone === 'string' ? receipt.timezone : null,
          receipt.channel as string,
          recipientRef,
          deliveryKey,
          receipt.provider_status as string,
          textFile,
          corrects.value,
          contentHash,
          payloadJson,
          now,
          now,
        ],
      );
      const row = queryOne<FunnelReportRow>(
        `SELECT * FROM funnel_report_receipts WHERE company_id = ? AND report_id = ? AND revision = ?`,
        [s.companyId, reportId, revision],
      )!;
      return accept(mapReportRow(row), false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'report delivery conflicts with an existing row');
    throw err;
  }
}

/** The report receipts for one run, ordered by period then report. */
export function listReportReceipts(scope: FunnelScope, runId: string): FunnelReportReceipt[] {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return [];
  return queryAll<FunnelReportRow>(
    `SELECT * FROM funnel_report_receipts
      WHERE company_id = ? AND location_id = ? AND run_id = ?
      ORDER BY period_start ASC, report_id ASC, revision ASC`,
    [s.companyId, s.locationId, id],
  ).map(mapReportRow);
}

// ---------------------------------------------------------------------------
// Page routing read model (funnel_destinations, funnel_audience_pages,
// funnel_experiments)
// ---------------------------------------------------------------------------

export type FunnelDestinationVersion = { version: 'A' | 'B'; revision: number; page_id: string | null };

export interface FunnelDestinationPage {
  page_key: string;
  address: string | null;
  rules: Dict;
  state: FunnelPageState;
  versions: FunnelDestinationVersion[];
}

export interface FunnelDestination {
  destination_id: string;
  revision: number;
  run_id: string;
  promise_id: string | null;
  main_address: string;
  target: { kind: FunnelTargetKind; ref: string };
  link_version: number;
  source_precision: FunnelSourcePrecision;
  approved_default: { target: { kind: FunnelTargetKind; ref: string }; approval_id: string | null };
  approved_tags: string[];
  default_page_key: string | null;
  pages: FunnelDestinationPage[];
}

export interface FunnelActiveTest {
  experiment_id: string;
  state: FunnelExperimentState;
  revision: number;
  scope: { destination_id: string; page_key: string };
  baseline: { version: 'A' | 'B'; revision: number };
  challenger: { version: 'A' | 'B'; revision: number };
}

export interface FunnelPageRouting {
  destination_id: string;
  run_id: string;
  /** The destination revision an approval for this routing refers to. */
  revision: number;
  approval_revision: number;
  promise_id: string | null;
  main_address: string;
  target: { kind: FunnelTargetKind; ref: string };
  link_version: number;
  source_precision: FunnelSourcePrecision;
  approved_default: { target: { kind: FunnelTargetKind; ref: string }; approval_id: string | null };
  approved_tags: string[];
  default_page_key: string | null;
  pages: Array<FunnelDestinationPage & { is_default: boolean }>;
  active_test: FunnelActiveTest | null;
  active_tests: FunnelActiveTest[];
}

export interface FunnelExperiment {
  experiment_id: string;
  revision: number;
  run_id: string;
  state: FunnelExperimentState;
  route: { destination_id: string; page_key: string };
  baseline: { version: 'A' | 'B'; revision: number };
  challenger: { version: 'A' | 'B'; revision: number };
  decision_id: string | null;
  old_route: string | null;
  new_route: string | null;
  recovery_status: 'not_needed' | 'ready' | 'restoring' | 'restored' | 'unresolved';
}

interface FunnelDestinationRow {
  company_id: string;
  location_id: string;
  destination_id: string;
  revision: number;
  run_id: string;
  promise_id: string | null;
  main_address: string;
  target_kind: string;
  target_ref: string;
  link_version: number;
  source_precision: string;
  approved_default_kind: string;
  approved_default_ref: string;
  approved_default_approval_id: string | null;
  approved_tags_json: string;
  default_page_key: string | null;
  payload_sha256: string;
  payload_json: string;
}

interface FunnelAudiencePageRow {
  page_key: string;
  address: string | null;
  rules_json: string;
  state: string;
  versions_json: string;
}

interface FunnelExperimentRow {
  company_id: string;
  location_id: string;
  experiment_id: string;
  revision: number;
  run_id: string;
  destination_id: string;
  page_key: string;
  state: string;
  baseline_version: string;
  baseline_revision: number;
  challenger_version: string;
  challenger_revision: number;
  decision_id: string | null;
  old_route: string | null;
  new_route: string | null;
  recovery_status: string;
  payload_sha256: string;
  payload_json: string;
}

function validTarget(raw: unknown): raw is { kind: FunnelTargetKind; ref: string } {
  return isDict(raw) && inList(FUNNEL_TARGET_KINDS, raw.kind) && typeof raw.ref === 'string' && raw.ref.trim().length > 0;
}

function validateRules(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!isDict(raw)) return 'rules must be an object';
  for (const key of Object.keys(raw)) {
    if (!inList(FUNNEL_RULE_SECTIONS, key)) return `rules has an unknown section ${key}`;
  }
  const list = (key: string, allowed: (value: unknown) => boolean): string | null => {
    if (raw[key] === undefined) return null;
    const value = raw[key];
    if (!Array.isArray(value) || value.length === 0) return `rules.${key} must be a non-empty array`;
    if (!value.every(allowed)) return `rules.${key} holds an invalid value`;
    return null;
  };
  const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  for (const key of ['keyword', 'campaign', 'ad_group', 'ad']) {
    const problem = list(key, text);
    if (problem) return problem;
  }
  const deviceProblem = list('device', (value) => inList(['phone', 'tablet', 'desktop'], value));
  if (deviceProblem) return deviceProblem;
  const dayProblem = list('days', (value) => inList(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], value));
  if (dayProblem) return dayProblem;
  const hourProblem = list('hours', (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23);
  if (hourProblem) return hourProblem;
  if (raw.dates !== undefined) {
    if (!isDict(raw.dates) || typeof raw.dates.from !== 'string' || typeof raw.dates.to !== 'string') {
      return 'rules.dates must be {from, to} dates';
    }
    if (!DATE_RE.test(raw.dates.from) || !DATE_RE.test(raw.dates.to)) return 'rules.dates must be YYYY-MM-DD dates';
  }
  if (raw.audience_tag !== undefined && !(typeof raw.audience_tag === 'string' && TAG_RE.test(raw.audience_tag))) {
    return 'rules.audience_tag must be an audience tag';
  }
  return null;
}

function normalizePageVersions(raw: unknown): { ok: true; value: FunnelDestinationVersion[] } | { ok: false; detail: string } {
  // Version is narrowed to 'A' | 'B' below before it enters the result.
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) {
    return { ok: false, detail: 'versions must hold one or two stored versions' };
  }
  const out: FunnelDestinationVersion[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isDict(item)) return { ok: false, detail: 'each version must be an object' };
    if (!inList(['A', 'B'], item.version)) return { ok: false, detail: 'version must be A or B' };
    const revision = parsePositiveInt(item.revision);
    if (revision === null) return { ok: false, detail: 'version revision must be a positive integer' };
    const pageId = parseOptionalText(item.page_id);
    if (!pageId.ok) return { ok: false, detail: 'version page_id must be a non-empty string or null' };
    if (seen.has(item.version)) return { ok: false, detail: 'a page has at most one row per version' };
    seen.add(item.version);
    out.push({ version: item.version as 'A' | 'B', revision, page_id: pageId.value });
  }
  return { ok: true, value: out };
}

/**
 * Save one Destination revision with its audience pages (Convert & Flow
 * addresses, rule sections, state and each page's versions). One row per
 * destination revision: the same content is a replay and changed content is a
 * conflict.
 */
export function saveDestination(scope: FunnelScope, destination: Dict): FunnelWriteResult<FunnelDestination> {
  const s = assertScope(scope);
  if (!isDict(destination)) return refuse('invalid_input', 'destination must be an object');
  const destinationId = nonEmpty(destination.destination_id);
  if (!destinationId) return refuse('invalid_input', 'destination_id is required');
  const revision = parsePositiveInt(destination.revision);
  if (revision === null) return refuse('invalid_input', 'revision must be a positive integer');
  const runId = nonEmpty(destination.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  const promiseId = parseOptionalText(destination.promise_id);
  if (!promiseId.ok) return refuse('invalid_input', 'promise_id must be a non-empty string or null');
  if (!validTarget(destination.target)) {
    return refuse('invalid_input', `target must be {kind: ${FUNNEL_TARGET_KINDS.join('|')}, ref}`);
  }
  const target = { kind: destination.target.kind, ref: destination.target.ref.trim() };
  const linkVersionRaw = destination.link_version === undefined ? 1 : destination.link_version;
  const linkVersion = parsePositiveInt(linkVersionRaw);
  if (linkVersion === null) return refuse('invalid_input', 'link_version must be a positive integer');
  if (!inList(FUNNEL_SOURCE_PRECISIONS, destination.source_precision)) {
    return refuse('invalid_input', `source_precision must be one of ${FUNNEL_SOURCE_PRECISIONS.join(', ')}`);
  }
  if (!isDict(destination.approved_default) || !validTarget(destination.approved_default.target)) {
    return refuse('invalid_input', 'approved_default must be {target, approval_id}');
  }
  const defaultApproval = parseOptionalText(destination.approved_default.approval_id);
  if (!defaultApproval.ok) return refuse('invalid_input', 'approved_default.approval_id must be a non-empty string or null');
  const approvedDefault = {
    target: {
      kind: destination.approved_default.target.kind,
      ref: destination.approved_default.target.ref.trim(),
    },
    approval_id: defaultApproval.value,
  };

  const rawTags = destination.approved_tags === undefined ? [] : destination.approved_tags;
  if (!Array.isArray(rawTags) || !rawTags.every((tag) => typeof tag === 'string' && TAG_RE.test(tag))) {
    return refuse('invalid_input', 'approved_tags must be an array of audience tags');
  }
  const approvedTags = [...new Set(rawTags as string[])];
  if (approvedTags.length !== rawTags.length) return refuse('invalid_input', 'approved_tags must not repeat a tag');
  const defaultPageKey = parseOptionalText(destination.default_page_key);
  if (!defaultPageKey.ok) return refuse('invalid_input', 'default_page_key must be a non-empty string or null');

  const rawPages = destination.pages === undefined ? [] : destination.pages;
  if (!Array.isArray(rawPages)) return refuse('invalid_input', 'pages must be an array');
  const pages: FunnelDestinationPage[] = [];
  const pageKeys = new Set<string>();
  for (const rawPage of rawPages) {
    if (!isDict(rawPage)) return refuse('invalid_input', 'each page must be an object');
    const pageKey = nonEmpty(rawPage.page_key);
    if (!pageKey) return refuse('invalid_input', 'page_key is required on every page');
    if (pageKeys.has(pageKey)) return refuse('invalid_input', `page ${pageKey} appears twice`);
    pageKeys.add(pageKey);
    const address = parseOptionalText(rawPage.address);
    if (!address.ok || (address.value !== null && !HTTPS_URL_RE.test(address.value))) {
      return refuse('invalid_input', `page ${pageKey} address must be a Convert & Flow https address or null`);
    }
    let rules: Dict = {};
    if (rawPage.rules !== undefined) {
      const problem = validateRules(rawPage.rules);
      if (problem) return refuse('invalid_input', `page ${pageKey}: ${problem}`);
      rules = rawPage.rules as Dict;
    }
    if (!inList(FUNNEL_PAGE_STATES, rawPage.state)) {
      return refuse('invalid_input', `page ${pageKey} state must be one of ${FUNNEL_PAGE_STATES.join(', ')}`);
    }
    const versions = normalizePageVersions(rawPage.versions);
    if (!versions.ok) return refuse('invalid_input', `page ${pageKey}: ${versions.detail}`);
    pages.push({
      page_key: pageKey,
      address: address.value,
      rules,
      state: rawPage.state as FunnelPageState,
      versions: versions.value,
    });
  }
  if (defaultPageKey.value !== null && pages.length > 0 && !pageKeys.has(defaultPageKey.value)) {
    return refuse('invalid_input', 'default_page_key must name one of the audience pages');
  }

  const normalized: FunnelDestination = {
    destination_id: destinationId,
    revision,
    run_id: runId,
    promise_id: promiseId.value,
    main_address: target.ref,
    target,
    link_version: linkVersion,
    source_precision: destination.source_precision as FunnelSourcePrecision,
    approved_default: approvedDefault,
    approved_tags: approvedTags,
    default_page_key: defaultPageKey.value,
    pages,
  };
  const payloadJson = canonicalJson(normalized);
  const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
  const now = nowIso();

  try {
    return transaction(() => {
      const existing = queryOne<FunnelDestinationRow>(
        `SELECT payload_sha256, payload_json, location_id FROM funnel_destinations
          WHERE company_id = ? AND destination_id = ? AND revision = ?`,
        [s.companyId, destinationId, revision],
      );
      if (existing) {
        if (existing.location_id !== s.locationId) {
          return refuse<FunnelDestination>('conflict', 'this destination revision belongs to another location of this company');
        }
        if (existing.payload_sha256 !== payloadHash) {
          return refuse<FunnelDestination>('conflict', 'this destination revision is written once; changed content is a conflict');
        }
        return accept(JSON.parse(existing.payload_json) as FunnelDestination, true);
      }
      run(
        `INSERT INTO funnel_destinations
           (company_id, location_id, destination_id, revision, run_id, promise_id, main_address, target_kind, target_ref,
            link_version, source_precision, approved_default_kind, approved_default_ref, approved_default_approval_id,
            approved_tags_json, default_page_key, payload_sha256, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          destinationId,
          revision,
          runId,
          promiseId.value,
          target.ref,
          target.kind,
          target.ref,
          linkVersion,
          destination.source_precision,
          approvedDefault.target.kind,
          approvedDefault.target.ref,
          approvedDefault.approval_id,
          JSON.stringify(approvedTags),
          defaultPageKey.value,
          payloadHash,
          payloadJson,
          now,
        ],
      );
      for (const page of pages) {
        run(
          `INSERT INTO funnel_audience_pages
             (company_id, location_id, destination_id, destination_revision, page_key, address, rules_json, state, versions_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            s.companyId,
            s.locationId,
            destinationId,
            revision,
            page.page_key,
            page.address,
            canonicalJson(page.rules),
            page.state,
            canonicalJson(page.versions),
            now,
          ],
        );
      }
      return accept(normalized, false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'destination conflicts with an existing row');
    throw err;
  }
}

/**
 * Save one Experiment revision (the active test and its scope: which page's
 * visitors it splits). One row per (experiment_id, revision): the same content
 * is a replay and changed content is a conflict.
 */
export function saveExperiment(scope: FunnelScope, input: Dict): FunnelWriteResult<FunnelExperiment> {
  const s = assertScope(scope);
  if (!isDict(input)) return refuse('invalid_input', 'experiment must be an object');
  const experimentId = nonEmpty(input.experiment_id);
  if (!experimentId) return refuse('invalid_input', 'experiment_id is required');
  const revision = parsePositiveInt(input.revision);
  if (revision === null) return refuse('invalid_input', 'revision must be a positive integer');
  const runId = nonEmpty(input.run_id);
  if (!runId) return refuse('invalid_input', 'run_id is required');
  if (!inList(FUNNEL_EXPERIMENT_STATES, input.state)) {
    return refuse('invalid_state', `state must be one of ${FUNNEL_EXPERIMENT_STATES.join(', ')}`);
  }
  if (!isDict(input.route)) return refuse('invalid_input', 'route {destination_id, page_key} is required');
  const destId = nonEmpty(input.route.destination_id);
  const pageKey = nonEmpty(input.route.page_key);
  if (!destId || !pageKey) return refuse('invalid_input', 'route needs destination_id and page_key');
  const parseArm = (raw: unknown): { version: 'A' | 'B'; revision: number } | null => {
    if (!isDict(raw) || !inList(['A', 'B'], raw.version)) return null;
    const rev = parsePositiveInt(raw.revision);
    if (rev === null) return null;
    return { version: raw.version as 'A' | 'B', revision: rev };
  };
  const baseline = parseArm(input.baseline);
  const challenger = parseArm(input.challenger);
  if (!baseline || !challenger) return refuse('invalid_input', 'baseline and challenger need {version, revision}');
  const decisionId = parseOptionalText(input.decision_id);
  if (!decisionId.ok) return refuse('invalid_input', 'decision_id must be a non-empty string or null');
  const oldRoute = parseOptionalText(input.old_route);
  const newRoute = parseOptionalText(input.new_route);
  if (!oldRoute.ok || !newRoute.ok) return refuse('invalid_input', 'old_route and new_route must be non-empty strings or null');
  const recoveryStatus = input.recovery_status === undefined ? 'not_needed' : input.recovery_status;
  if (!inList(['not_needed', 'ready', 'restoring', 'restored', 'unresolved'], recoveryStatus)) {
    return refuse('invalid_state', 'recovery_status is not a known value');
  }

  const normalized: FunnelExperiment = {
    experiment_id: experimentId,
    revision,
    run_id: runId,
    state: input.state as FunnelExperimentState,
    route: { destination_id: destId, page_key: pageKey },
    baseline,
    challenger,
    decision_id: decisionId.value,
    old_route: oldRoute.value,
    new_route: newRoute.value,
    recovery_status: recoveryStatus as FunnelExperiment['recovery_status'],
  };
  const payloadJson = canonicalJson(normalized);
  const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
  const now = nowIso();

  try {
    return transaction(() => {
      const existing = queryOne<FunnelExperimentRow>(
        `SELECT * FROM funnel_experiments WHERE company_id = ? AND experiment_id = ? AND revision = ?`,
        [s.companyId, experimentId, revision],
      );
      if (existing) {
        if (existing.location_id !== s.locationId) {
          return refuse<FunnelExperiment>('conflict', 'this experiment revision belongs to another location of this company');
        }
        if (existing.payload_json !== payloadJson) {
          return refuse<FunnelExperiment>('conflict', 'this experiment revision is written once; changed content is a conflict');
        }
        return accept(JSON.parse(existing.payload_json) as FunnelExperiment, true);
      }
      run(
        `INSERT INTO funnel_experiments
           (company_id, location_id, experiment_id, revision, run_id, destination_id, page_key, state,
            baseline_version, baseline_revision, challenger_version, challenger_revision, decision_id,
            old_route, new_route, recovery_status, payload_sha256, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.companyId,
          s.locationId,
          experimentId,
          revision,
          runId,
          destId,
          pageKey,
          input.state,
          baseline.version,
          baseline.revision,
          challenger.version,
          challenger.revision,
          decisionId.value,
          oldRoute.value,
          newRoute.value,
          recoveryStatus,
          payloadHash,
          payloadJson,
          now,
          now,
        ],
      );
      return accept(normalized, false);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('conflict', 'experiment conflicts with an existing row');
    throw err;
  }
}

/**
 * The page routing read model for one run (and destination, when given): the
 * main address, the audience pages with their Convert & Flow addresses, rule
 * sections, states and two versions, the default page, the active test(s) and
 * their scope, and the destination revision an approval refers to.
 */
export function pageRouting(scope: FunnelScope, runId: string, destinationId?: string | null): FunnelPageRouting | null {
  const s = assertScope(scope);
  const id = nonEmpty(runId);
  if (!id) return null;
  const wantedDestination = nonEmpty(destinationId ?? null);

  const dest = wantedDestination
    ? queryOne<FunnelDestinationRow>(
        `SELECT * FROM funnel_destinations
          WHERE company_id = ? AND location_id = ? AND run_id = ? AND destination_id = ?
          ORDER BY revision DESC LIMIT 1`,
        [s.companyId, s.locationId, id, wantedDestination],
      )
    : queryOne<FunnelDestinationRow>(
        `SELECT * FROM funnel_destinations d
          WHERE d.company_id = ? AND d.location_id = ? AND d.run_id = ?
            AND d.revision = (
              SELECT MAX(d2.revision) FROM funnel_destinations d2
               WHERE d2.company_id = d.company_id AND d2.location_id = d.location_id
                 AND d2.run_id = d.run_id AND d2.destination_id = d.destination_id
            )
          ORDER BY d.destination_id ASC LIMIT 1`,
        [s.companyId, s.locationId, id],
      );
  if (!dest) return null;

  const pageRows = queryAll<FunnelAudiencePageRow>(
    `SELECT page_key, address, rules_json, state, versions_json
       FROM funnel_audience_pages
      WHERE company_id = ? AND location_id = ? AND destination_id = ? AND destination_revision = ?
      ORDER BY page_key ASC`,
    [s.companyId, s.locationId, dest.destination_id, dest.revision],
  );
  const pages = pageRows.map((row) => ({
    page_key: row.page_key,
    address: row.address,
    rules: JSON.parse(row.rules_json) as Dict,
    state: row.state as FunnelPageState,
    versions: JSON.parse(row.versions_json) as FunnelDestinationVersion[],
    is_default: dest.default_page_key === row.page_key,
  }));

  const activeRows = queryAll<FunnelExperimentRow>(
    `SELECT e.* FROM funnel_experiments e
      WHERE e.company_id = ? AND e.location_id = ? AND e.run_id = ? AND e.destination_id = ?
        AND e.revision = (
          SELECT MAX(e2.revision) FROM funnel_experiments e2
           WHERE e2.company_id = e.company_id AND e2.location_id = e.location_id
             AND e2.experiment_id = e.experiment_id
        )
        AND e.state IN (${FUNNEL_ACTIVE_TEST_STATES.map(() => '?').join(', ')})
      ORDER BY e.page_key ASC, e.experiment_id ASC`,
    [s.companyId, s.locationId, id, dest.destination_id, ...FUNNEL_ACTIVE_TEST_STATES],
  );
  const activeTests: FunnelActiveTest[] = activeRows.map((row) => ({
    experiment_id: row.experiment_id,
    state: row.state as FunnelExperimentState,
    revision: row.revision,
    scope: { destination_id: row.destination_id, page_key: row.page_key },
    baseline: { version: row.baseline_version as 'A' | 'B', revision: row.baseline_revision },
    challenger: { version: row.challenger_version as 'A' | 'B', revision: row.challenger_revision },
  }));

  return {
    destination_id: dest.destination_id,
    run_id: dest.run_id,
    revision: dest.revision,
    approval_revision: dest.revision,
    promise_id: dest.promise_id,
    main_address: dest.main_address,
    target: { kind: dest.target_kind as FunnelTargetKind, ref: dest.target_ref },
    link_version: dest.link_version,
    source_precision: dest.source_precision as FunnelSourcePrecision,
    approved_default: {
      target: { kind: dest.approved_default_kind as FunnelTargetKind, ref: dest.approved_default_ref },
      approval_id: dest.approved_default_approval_id,
    },
    approved_tags: JSON.parse(dest.approved_tags_json) as string[],
    default_page_key: dest.default_page_key,
    pages,
    active_test: activeTests[0] ?? null,
    active_tests: activeTests,
  };
}
