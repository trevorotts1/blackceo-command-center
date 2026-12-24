/**
 * F119 — Command Center: keeping the board and the records in step (CC3).
 *
 * Every minute, and when the owner opens the board or a campaign view, this
 * asks the paired app for the events after this box's stored point with a
 * signed `read_events` door call (F97, contract `interface-call`). Each event
 * goes to F52's `storeFunnelEvent`, the one function the events route uses, so
 * the campaign record, the Activity list and K01's cards update exactly as for
 * a box-run campaign. An app approval event (`event_type` `approval`) also
 * mirrors its approval record into Command Center's approvals inbox and
 * waiting-on-you list (F121). The new point is stored only after the event is
 * stored and mirrored.
 *
 * A finished stage's run file comes with its event (`result_files`) and is put
 * where K01 opens a result, so the board and the app's strip (F113) agree.
 *
 * One event for another company is refused and logged, and the point stops
 * before it so it is never passed over silently. A kill switch
 * (DISABLE_FUNNEL_CLOUD_SYNC=1) makes the job do nothing and say "disabled".
 * Nothing here imports or calls the OpenClaw gateway.
 *
 * The point and the refusal log live in the existing `events` table, beside
 * K01's board markers and F52's queued commands: no new table, no migration.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { queryOne, run } from '@/lib/db';
import { tenantRegistration } from '@/lib/auth/tenant-context';
import { mirrorAppApproval } from '@/lib/funnel-approval-mirror';
import { workspaceBase } from '@/lib/funnel-board';
import { storeFunnelEvent } from '@/lib/funnel-events';
import { FUNNEL_ORIGIN_DOORS, registerFunnelRun } from '@/lib/funnel-runs';
import {
  canonicalJson,
  FunnelStudioError,
  loadFunnelStudioPairing,
  signFunnelStudioPayload,
  type FunnelStudioPairing,
} from '@/lib/funnel-studio-pair';

export const FUNNEL_CLOUD_SYNC_KILL_SWITCH = 'DISABLE_FUNNEL_CLOUD_SYNC';
export const FUNNEL_CLOUD_SYNC_CRON = '* * * * *';
export const FUNNEL_CLOUD_SYNC_DOOR = 'schedule';
export const FUNNEL_CLOUD_SYNC_POINT_PREFIX = 'funnel-cloud-sync:point:';
export const FUNNEL_CLOUD_SYNC_REFUSED_PREFIX = 'funnel-cloud-sync:refused:';
export const FUNNEL_CLOUD_SYNC_POINT_TYPE = 'funnel_cloud_sync_point';
export const FUNNEL_CLOUD_SYNC_REFUSED_TYPE = 'funnel_cloud_sync_refused';

export const FUNNEL_CLOUD_SYNC_TRIGGERS = ['minute', 'board_open', 'campaign_view'] as const;
export type FunnelCloudSyncTrigger = (typeof FUNNEL_CLOUD_SYNC_TRIGGERS)[number];

export interface FunnelCloudSyncInput {
  trigger?: FunnelCloudSyncTrigger;
  nowMs?: number;
}

export interface FunnelCloudSyncRefusal {
  event_id: string | null;
  reason: string;
  detail: string;
}

export interface FunnelCloudSyncResult {
  ok: boolean;
  status: 'disabled' | 'not_paired' | 'idle' | 'synced' | 'refused' | 'unreachable' | 'error';
  skippedReason?: string;
  trigger: FunnelCloudSyncTrigger;
  after: string | null;
  next_after: string | null;
  point: string | null;
  pulled: number;
  stored: number;
  replayed: number;
  moved: number;
  refusal?: FunnelCloudSyncRefusal;
  error?: string;
}

type Dict = Record<string, unknown>;

const isObj = (value: unknown): value is Dict => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const LINE_RE = /^[^\r\n]{1,300}$/;
const isId = (value: unknown): value is string => typeof value === 'string' && ID_RE.test(value);
const isPosInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1;
const inList = (list: readonly string[], value: unknown): value is string => typeof value === 'string' && list.includes(value);

const BUILD_STATES = ['draft', 'waiting', 'verified', 'failed'] as const;
const DELIVERY_STATES = ['absent', 'draft', 'submitted', 'under_review', 'live', 'paused', 'rejected', 'unknown'] as const;
const EXPERIMENT_STATES = [
  'none', 'planned', 'collecting', 'holding', 'closed_to_analysis', 'awaiting_outcome_maturity',
  'awaiting_decision', 'switching', 'verified', 'restored', 'unresolved',
] as const;
const WORKING_MODES = ['do_it_for_me', 'drive_it_myself'] as const;
const TEMPERATURES = ['cold', 'warm', 'hot'] as const;

function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const APPROVAL_EVENT_PREFIX = 'approval';

/** The frozen approval record an app approval event carries, or null for any other event. */
function approvalRecordFromEvent(raw: Dict): unknown | null {
  const type = text(raw.event_type);
  if (type !== APPROVAL_EVENT_PREFIX && !type.startsWith(`${APPROVAL_EVENT_PREFIX}_`)) return null;
  const body = isObj(raw.body) ? raw.body : null;
  if (body && isObj(body.approval)) return body.approval;
  if (body && isObj(body.record)) return body.record;
  if (isObj(raw.approval)) return raw.approval;
  return body ?? raw;
}

/** The tenant this box serves; undefined lets the mirror resolve the one box tenant. */
function pairingTenantId(pairing: FunnelStudioPairing): string | undefined {
  try {
    return tenantRegistration(new URL(pairing.box_address).hostname.toLowerCase()).tenantId;
  } catch {
    return undefined;
  }
}

export function funnelCloudSyncDisabled(): boolean {
  const value = process.env[FUNNEL_CLOUD_SYNC_KILL_SWITCH];
  return value === '1' || value === 'true';
}

export function funnelCloudSyncPointId(companyId: string): string {
  return `${FUNNEL_CLOUD_SYNC_POINT_PREFIX}${companyId}`;
}

function readStoredPoint(companyId: string): string | null {
  const row = queryOne<{ metadata: string | null }>('SELECT metadata FROM events WHERE id = ?', [
    funnelCloudSyncPointId(companyId),
  ]);
  if (!row?.metadata) return null;
  try {
    const meta = JSON.parse(row.metadata) as unknown;
    if (isObj(meta) && meta.company_id === companyId && typeof meta.event_id === 'string' && meta.event_id.trim()) {
      return meta.event_id;
    }
  } catch {
    /* a damaged point reads as no point: events replay safely */
  }
  return null;
}

function writeStoredPoint(companyId: string, eventId: string, ms: number): void {
  run(
    `INSERT INTO events (id, type, task_id, message, metadata, created_at)
     VALUES (?, ?, NULL, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       type = excluded.type, message = excluded.message, metadata = excluded.metadata, created_at = excluded.created_at`,
    [
      funnelCloudSyncPointId(companyId),
      FUNNEL_CLOUD_SYNC_POINT_TYPE,
      eventId,
      JSON.stringify({ company_id: companyId, event_id: eventId }),
      new Date(ms).toISOString(),
    ],
  );
}

function recordRefusal(companyId: string, event: unknown, reason: string, detail: string, ms: number): FunnelCloudSyncRefusal {
  const raw = isObj(event) ? event : {};
  const eventId = text(raw.event_id) || null;
  const claimed = text(raw.client_id) || text(raw.company_id) || null;
  const key =
    eventId && ID_RE.test(eventId)
      ? eventId
      : `h_${createHash('sha256').update(JSON.stringify(event ?? null)).digest('hex').slice(0, 32)}`;
  const line = `Refused event ${eventId ?? '(no event id)'}: ${detail}`;
  console.warn(`[funnel-cloud-sync] ${line}`);
  try {
    run(
      `INSERT OR IGNORE INTO events (id, type, task_id, message, metadata, created_at)
       VALUES (?, ?, NULL, ?, ?, ?)`,
      [
        `${FUNNEL_CLOUD_SYNC_REFUSED_PREFIX}${companyId}:${key}`,
        FUNNEL_CLOUD_SYNC_REFUSED_TYPE,
        line,
        JSON.stringify({ company_id: companyId, event_id: eventId, claimed_company_id: claimed, reason }),
        new Date(ms).toISOString(),
      ],
    );
  } catch {
    /* a log write must not hide the refusal */
  }
  return { event_id: eventId, reason, detail };
}

function locationForEvent(companyId: string, runId: string, raw: Dict): string | null {
  const runRow = queryOne<{ location_id: string }>(
    `SELECT location_id FROM funnel_runs
      WHERE company_id = ? AND (run_id = ? OR campaign_run_id = ?)
      ORDER BY created_at ASC LIMIT 1`,
    [companyId, runId, runId],
  );
  if (runRow) return runRow.location_id;
  const location = text(raw.location_id);
  return location || null;
}

interface CampaignCheck {
  ok: boolean;
  campaign?: Dict;
  reason?: string;
  detail?: string;
}

function checkRunCampaign(companyId: string, raw: Dict): CampaignCheck {
  const body = isObj(raw.body) ? raw.body : null;
  const campaign = body && isObj(body.campaign) ? body.campaign : null;
  if (!campaign) return { ok: false, reason: 'invalid_input', detail: 'a run event needs body.campaign' };
  if (campaign.schema_version !== '1.0') {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.schema_version must be "1.0"' };
  }
  for (const field of ['client_id', 'workspace_id', 'location_id', 'run_id'] as const) {
    if (!isId(campaign[field])) return { ok: false, reason: 'invalid_input', detail: `campaign.${field} must be an id` };
  }
  if (campaign.client_id !== companyId) {
    return { ok: false, reason: 'scope_mismatch', detail: 'campaign.client_id is outside the paired company' };
  }
  if (campaign.run_id !== raw.run_id) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.run_id does not match the event run_id' };
  }
  if (campaign.location_id !== raw.location_id) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.location_id does not match the event location_id' };
  }
  const workspace = queryOne<{ company_id: string | null }>('SELECT company_id FROM workspaces WHERE id = ?', [
    campaign.workspace_id,
  ]);
  if (workspace?.company_id && workspace.company_id !== companyId) {
    return { ok: false, reason: 'scope_mismatch', detail: 'campaign.workspace_id belongs to another company' };
  }
  if (!isPosInt(campaign.revision)) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.revision must be a positive integer' };
  }
  if (!isPosInt(campaign.offer_revision)) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.offer_revision must be a positive integer' };
  }
  if (!inList(BUILD_STATES, campaign.build_state)) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.build_state is not a known build state' };
  }
  if (!inList(DELIVERY_STATES, campaign.provider_delivery_state)) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.provider_delivery_state is not a known delivery state' };
  }
  if (!inList(EXPERIMENT_STATES, campaign.experiment_state)) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.experiment_state is not a known experiment state' };
  }
  if (!inList(WORKING_MODES, campaign.working_mode)) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.working_mode is not a known working mode' };
  }
  for (const field of ['offer_name', 'goal'] as const) {
    if (campaign[field] !== undefined && (typeof campaign[field] !== 'string' || !LINE_RE.test(campaign[field]))) {
      return { ok: false, reason: 'invalid_input', detail: `campaign.${field} must be one plain line` };
    }
  }
  if (campaign.visitor_temperature !== undefined && !inList(TEMPERATURES, campaign.visitor_temperature)) {
    return { ok: false, reason: 'invalid_input', detail: 'campaign.visitor_temperature is not a known temperature' };
  }
  if (campaign.origin !== undefined) {
    const origin = campaign.origin;
    const valid =
      isObj(origin) &&
      inList(FUNNEL_ORIGIN_DOORS, origin.door) &&
      !Object.keys(origin).some((key) => key !== 'door' && key !== 'ref') &&
      (origin.ref === undefined || (typeof origin.ref === 'string' && /^[^\s]{1,200}$/.test(origin.ref)));
    if (!valid) return { ok: false, reason: 'invalid_input', detail: 'campaign.origin is not a known origin' };
  }
  return { ok: true, campaign };
}

/** Registers the run a `run` event carries, as the registration route does for a box-run campaign. */
function ensureCampaignRecord(
  companyId: string,
  event: Dict,
): { ok: true } | { ok: false; reason: string; detail: string } {
  const checked = checkRunCampaign(companyId, event);
  if (!checked.ok || !checked.campaign) {
    return { ok: false, reason: checked.reason ?? 'invalid_input', detail: checked.detail ?? 'campaign is not valid' };
  }
  const campaign = checked.campaign;
  const runId = campaign.run_id as string;
  const existing = queryOne<{ location_id: string }>(
    `SELECT location_id FROM funnel_runs
      WHERE company_id = ? AND (run_id = ? OR campaign_run_id = ?)
      ORDER BY created_at ASC LIMIT 1`,
    [companyId, runId, runId],
  );
  if (existing) {
    if (existing.location_id !== campaign.location_id) {
      return { ok: false, reason: 'scope_mismatch', detail: 'this run belongs to another location' };
    }
    return { ok: true };
  }

  let bindingId: string | null = null;
  if (event.binding_id !== undefined && event.binding_id !== null) {
    if (!isId(event.binding_id)) return { ok: false, reason: 'invalid_input', detail: 'binding_id must be an id' };
    bindingId = event.binding_id;
  }
  const extras: Dict = { revision: campaign.revision };
  for (const field of ['build_state', 'provider_delivery_state', 'experiment_state', 'offer_name', 'visitor_temperature', 'origin'] as const) {
    if (campaign[field] !== undefined) extras[field] = campaign[field];
  }
  const registered = registerFunnelRun(
    { companyId, locationId: campaign.location_id as string },
    {
      run_id: runId,
      request_key: text(event.event_id),
      campaign_run_id: runId,
      workspace_id: campaign.workspace_id as string,
      binding_id: bindingId,
      offer_revision: campaign.offer_revision as number,
      goal: typeof campaign.goal === 'string' ? campaign.goal : null,
      working_mode: campaign.working_mode as string,
      authority: 'cloud',
      payload: extras,
    },
  );
  if (!registered.ok) {
    return {
      ok: false,
      reason: registered.error === 'conflict' ? 'conflict' : 'invalid_input',
      detail: registered.detail,
    };
  }
  return { ok: true };
}

/**
 * Puts the run file a finished stage names into the workspace folder, only inside
 * this company's own run folder and never over a file the box already has.
 */
function keepResultFile(companyId: string, runId: string, raw: Dict, files: unknown): void {
  const ref = text(raw.result_ref);
  const content = isObj(files) ? files[ref] : null;
  const folder = `runs/${companyId}/${runId}/`.replace(/:/g, '+');
  if (typeof content !== 'string' || !ref.startsWith(folder) || ref.includes('\\')) return;
  if (ref.split('/').some((part) => part === '' || part === '.' || part === '..')) return;
  try {
    const base = path.resolve(workspaceBase());
    const file = path.join(base, ref);
    mkdirSync(path.dirname(file), { recursive: true });
    if (!realpathSync(path.dirname(file)).startsWith(realpathSync(base) + path.sep)) return;
    if (!statSync(file, { throwIfNoEntry: false })?.size) writeFileSync(file, Buffer.from(content, 'base64'));
  } catch (err) {
    // Without the file K01 keeps the card In Progress; the event itself is still stored.
    console.warn(`[funnel-cloud-sync] could not keep ${ref}: ${(err as Error).message}`);
  }
}

function emptyResult(trigger: FunnelCloudSyncTrigger, after: string | null): FunnelCloudSyncResult {
  return {
    ok: true,
    status: 'idle',
    trigger,
    after,
    next_after: after,
    point: after,
    pulled: 0,
    stored: 0,
    replayed: 0,
    moved: 0,
  };
}

/**
 * Pull the app's events after this box's stored point and put each one through
 * the events route's one function. `trigger` is `minute` for the scheduler and
 * `board_open` or `campaign_view` when the owner opens either screen.
 */
export async function syncFunnelCloudEvents(input: FunnelCloudSyncInput = {}): Promise<FunnelCloudSyncResult> {
  const trigger = input.trigger ?? 'minute';
  const nowMs = input.nowMs ?? Date.now();

  if (funnelCloudSyncDisabled()) {
    console.log(`[funnel-cloud-sync] disabled: ${FUNNEL_CLOUD_SYNC_KILL_SWITCH} is set`);
    return { ...emptyResult(trigger, null), status: 'disabled', skippedReason: 'disabled' };
  }

  const pairing = loadFunnelStudioPairing();
  if (!pairing) {
    return { ...emptyResult(trigger, null), status: 'not_paired', skippedReason: 'not paired' };
  }

  const companyId = pairing.company_id;
  const after = readStoredPoint(companyId);
  const call = {
    version: 1,
    call: 'read_events',
    request_key: `cloud-sync-${randomUUID()}`,
    door: FUNNEL_CLOUD_SYNC_DOOR,
    after,
    run_id: null,
  };
  const timestamp = isoSeconds(nowMs);

  let signature: string;
  try {
    signature = signFunnelStudioPayload(canonicalJson({ box_id: pairing.box_id, timestamp, call }));
  } catch (err) {
    const code = err instanceof FunnelStudioError ? err.code : 'sign_failed';
    console.warn(`[funnel-cloud-sync] could not sign the pull: ${code}`);
    return { ...emptyResult(trigger, after), ok: false, status: 'error', error: code };
  }

  let response: Response;
  try {
    response = await fetch(new URL('/api/v1/doors', pairing.app_address).toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-ufa-door-box': pairing.box_id,
        'x-ufa-door-time': timestamp,
        'x-ufa-door-signature': signature,
      },
      body: JSON.stringify(call),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    console.warn('[funnel-cloud-sync] app unreachable');
    return { ...emptyResult(trigger, after), ok: false, status: 'unreachable', error: 'app_unreachable' };
  }

  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  const answer: Dict = isObj(parsed) ? parsed : {};
  if (!response.ok || answer.ok !== true) {
    const error = text(answer.refusal) || `http_${response.status}`;
    console.warn(`[funnel-cloud-sync] app refused the pull: ${error}`);
    return { ...emptyResult(trigger, after), ok: false, status: 'refused', error };
  }
  if (answer.company_id !== companyId) {
    console.warn('[funnel-cloud-sync] refused app answer: another company');
    return { ...emptyResult(trigger, after), ok: false, status: 'refused', error: 'scope_mismatch' };
  }
  if (!Array.isArray(answer.events)) {
    console.warn('[funnel-cloud-sync] refused app answer: no events list');
    return { ...emptyResult(trigger, after), ok: false, status: 'refused', error: 'invalid_response' };
  }

  const events: unknown[] = answer.events;
  const result: FunnelCloudSyncResult = {
    ...emptyResult(trigger, after),
    status: events.length === 0 ? 'idle' : 'synced',
    next_after: typeof answer.next_after === 'string' ? answer.next_after : null,
    pulled: events.length,
  };

  for (const raw of events) {
    if (!isObj(raw)) {
      result.ok = false;
      result.status = 'refused';
      result.refusal = recordRefusal(companyId, raw, 'invalid_input', 'event is not an object', nowMs);
      return result;
    }
    const named = [raw.client_id, raw.company_id].filter((v): v is string => typeof v === 'string');
    const hasBadCompanyField = [raw.client_id, raw.company_id].some(
      (v) => v !== undefined && v !== null && typeof v !== 'string',
    );
    if (named.length === 0 || hasBadCompanyField || named.some((v) => v !== companyId)) {
      const other = named.some((v) => v !== companyId);
      result.ok = false;
      result.status = 'refused';
      result.refusal = recordRefusal(
        companyId,
        raw,
        other ? 'scope_mismatch' : 'invalid_input',
        other ? 'event belongs to another company' : named.length === 0 ? 'event has no client_id' : 'event company id is invalid',
        nowMs,
      );
      return result;
    }

    const eventId = text(raw.event_id);
    const runId = text(raw.run_id);
    if (!eventId || !runId) {
      result.ok = false;
      result.status = 'refused';
      result.refusal = recordRefusal(
        companyId,
        raw,
        'invalid_input',
        !eventId ? 'event has no event_id' : 'event has no run_id',
        nowMs,
      );
      return result;
    }
    const locationId = locationForEvent(companyId, runId, raw);
    if (!locationId) {
      result.ok = false;
      result.status = 'refused';
      result.refusal = recordRefusal(companyId, raw, 'invalid_input', 'event has no location_id', nowMs);
      return result;
    }

    keepResultFile(companyId, runId, raw, answer.result_files);
    const stored = await storeFunnelEvent({ companyId, locationId, runId }, raw);
    if (!stored.ok) {
      result.ok = false;
      result.status = 'refused';
      result.refusal = recordRefusal(
        companyId,
        raw,
        stored.error || 'refused',
        stored.detail || 'event refused',
        nowMs,
      );
      return result;
    }
    if (stored.replayed) result.replayed += 1;
    else result.stored += 1;
    if (stored.board?.applied) result.moved += 1;

    if (raw.event_type === 'run') {
      const registered = ensureCampaignRecord(companyId, raw);
      if (!registered.ok) {
        result.ok = false;
        result.status = 'refused';
        result.refusal = recordRefusal(companyId, raw, registered.reason, registered.detail, nowMs);
        return result;
      }
    }

    const approvalRecord = approvalRecordFromEvent(raw);
    if (approvalRecord !== null) {
      const mirrored = mirrorAppApproval(approvalRecord, { tenantId: pairingTenantId(pairing), nowMs });
      if (mirrored.status !== 200 && mirrored.status !== 201) {
        result.ok = false;
        result.status = 'refused';
        result.refusal = recordRefusal(
          companyId,
          raw,
          text(mirrored.payload.error) || 'approval_refused',
          text(mirrored.payload.detail) || text(mirrored.payload.message) || 'approval could not be mirrored',
          nowMs,
        );
        return result;
      }
    }

    writeStoredPoint(companyId, eventId, nowMs);
    result.point = eventId;
  }

  return result;
}
