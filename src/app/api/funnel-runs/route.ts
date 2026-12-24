import { NextRequest, NextResponse } from 'next/server';
import { queryOne, run } from '@/lib/db';
import {
  registerFunnelRun,
  readFunnelRun,
  type FunnelRun,
  type FunnelScope,
  type RegisterFunnelRunInput,
} from '@/lib/funnel-runs';
import {
  authenticate,
  canonicalJson,
  findRunForCompany,
  sha256Hex,
  verifyWebhookSignature,
  workspaceScope,
} from './_lib';
import { isFunnelId, isFunnelObject } from '@/lib/funnel-commands';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * POST /api/funnel-runs — register a campaign run (F52, REA section 11).
 *
 * Accepts the shape the engine's host sends from its `run` named event:
 *   { event_id, campaign: <Campaign contract record> }
 * and the flat registration shape used by direct callers:
 *   { run_id, request_key, location_id, workspace_id?, binding_id?, funnel_epic_id?,
 *     ad_job_id?, offer_revision?, goal?, working_mode?, authority?, revision? }
 *
 * Scope: the company comes from the verified caller (`resolveTenantContext`); a
 * campaign.client_id, client_id or company_id that differs is refused 403 and
 * nothing is written. The run is bound to the location it names.
 *
 * Idempotent: the same caller key with the same content returns the stored run
 * (200, replayed). A changed payload with the same key is a conflict (409), except
 * a `run` event carrying a higher campaign revision for the same key, which
 * updates the projection (200, updated) — that is how a new revision is told.
 */

const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const LINE = /^[^\r\n]{1,300}$/;

const BUILD_STATES = ['draft', 'waiting', 'verified', 'failed'];
const DELIVERY_STATES = ['absent', 'draft', 'submitted', 'under_review', 'live', 'paused', 'rejected', 'unknown'];
const EXPERIMENT_STATES = [
  'none', 'planned', 'collecting', 'holding', 'closed_to_analysis', 'awaiting_outcome_maturity',
  'awaiting_decision', 'switching', 'verified', 'restored', 'unresolved',
];
const WORKING_MODES = ['do_it_for_me', 'drive_it_myself'];
const TEMPERATURES = ['cold', 'warm', 'hot'];
const DOORS = ['chat', 'app', 'claude-nine', 'schedule'];
const AUTHORITIES = ['box', 'cloud'];

interface Failure {
  ok: false;
  status: number;
  error: string;
  detail: string;
}

const refuse = (status: number, error: string, detail: string): Failure => ({ ok: false, status, error, detail });
const isLine = (v: unknown): v is string => typeof v === 'string' && LINE.test(v);
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const inList = (list: string[], v: unknown): v is string => typeof v === 'string' && list.includes(v);

function checkOrigin(origin: unknown): string | null {
  if (origin === undefined) return null;
  if (!isFunnelObject(origin)) return 'origin must be an object';
  const extra = Object.keys(origin).find((k) => k !== 'door' && k !== 'ref');
  if (extra) return `origin has an unexpected field ${extra}`;
  if (!inList(DOORS, origin.door)) return `origin.door must be one of ${DOORS.join(', ')}`;
  if (origin.ref !== undefined && (typeof origin.ref !== 'string' || !/^[^\s]{1,200}$/.test(origin.ref))) {
    return 'origin.ref must be one non-empty token with no spaces';
  }
  return null;
}

interface Normalized {
  ok: true;
  run_id: string;
  campaign_run_id: string;
  request_key: string;
  location_id: string;
  workspace_id: string | null;
  binding_id: string | null;
  funnel_epic_id: string | null;
  ad_job_id: string | null;
  offer_revision: number | null;
  goal: string | null;
  working_mode: string;
  authority: string;
  revision: number;
  extras: Record<string, unknown>;
  /** Which optional fields the caller actually named (flat shape keeps the stored value when left out). */
  named: { binding_id: boolean; funnel_epic_id: boolean; ad_job_id: boolean; offer_revision: boolean; goal: boolean; working_mode: boolean; workspace_id: boolean };
}

function normalizeRegistration(body: Record<string, unknown>, companyId: string): Normalized | Failure {
  const authorityRaw = body.authority === undefined || body.authority === null ? 'box' : body.authority;
  if (!inList(AUTHORITIES, authorityRaw)) {
    return refuse(422, 'invalid_authority', `authority must be one of ${AUTHORITIES.join(', ')}`);
  }
  const authority = authorityRaw;

  if (body.campaign !== undefined) {
    const c = body.campaign;
    if (!isFunnelObject(c)) return refuse(400, 'invalid_input', 'campaign must be an object');
    const version = c.schema_version;
    if (version !== '1.0') {
      return refuse(422, 'unsupported_version', `campaign.schema_version must be "1.0"; got ${JSON.stringify(version ?? null)}`);
    }
    const allowed = [
      'schema_version', 'client_id', 'workspace_id', 'location_id', 'run_id', 'revision', 'offer_revision',
      'build_state', 'provider_delivery_state', 'experiment_state', 'working_mode', 'offer_name', 'goal',
      'visitor_temperature', 'origin',
    ];
    const extra = Object.keys(c).find((k) => !allowed.includes(k));
    if (extra) return refuse(400, 'invalid_input', `campaign has an unexpected field ${extra}`);
    for (const field of ['client_id', 'workspace_id', 'location_id', 'run_id'] as const) {
      if (!isFunnelId(c[field])) return refuse(400, 'invalid_input', `campaign.${field} must be an id`);
    }
    if (c.client_id !== companyId) {
      return refuse(403, 'scope_mismatch', 'campaign.client_id is outside the caller scope');
    }
    const ws = workspaceScope(c.workspace_id, companyId);
    if (!ws.ok) return refuse(ws.status, ws.status === 403 ? 'scope_mismatch' : 'invalid_input', ws.detail);
    if (!isPosInt(c.revision)) return refuse(400, 'invalid_input', 'campaign.revision must be a positive integer');
    if (!isPosInt(c.offer_revision)) return refuse(400, 'invalid_input', 'campaign.offer_revision must be a positive integer');
    if (!inList(BUILD_STATES, c.build_state)) return refuse(400, 'invalid_input', 'campaign.build_state is not a known build state');
    if (!inList(DELIVERY_STATES, c.provider_delivery_state)) {
      return refuse(400, 'invalid_input', 'campaign.provider_delivery_state is not a known delivery state');
    }
    if (!inList(EXPERIMENT_STATES, c.experiment_state)) {
      return refuse(400, 'invalid_input', 'campaign.experiment_state is not a known experiment state');
    }
    if (!inList(WORKING_MODES, c.working_mode)) {
      return refuse(400, 'invalid_input', `campaign.working_mode must be one of ${WORKING_MODES.join(', ')}`);
    }
    if (c.offer_name !== undefined && !/^[^\r\n]{1,300}$/.test(String(c.offer_name))) {
      return refuse(400, 'invalid_input', 'campaign.offer_name must be one plain line');
    }
    if (c.goal !== undefined && !/^[^\r\n]{1,300}$/.test(String(c.goal))) {
      return refuse(400, 'invalid_input', 'campaign.goal must be one plain line');
    }
    if (c.visitor_temperature !== undefined && !inList(TEMPERATURES, c.visitor_temperature)) {
      return refuse(400, 'invalid_input', `campaign.visitor_temperature must be one of ${TEMPERATURES.join(', ')}`);
    }
    const originProblem = checkOrigin(c.origin);
    if (originProblem) return refuse(400, 'invalid_input', `campaign: ${originProblem}`);

    const eventId = body.event_id === undefined ? `run:${c.run_id as string}` : body.event_id;
    if (!isFunnelId(eventId)) return refuse(400, 'invalid_input', 'event_id must be an id');
    const optionalId = (name: 'binding_id' | 'funnel_epic_id' | 'ad_job_id'): string | null | Failure => {
      const value = body[name];
      if (value === undefined || value === null) return null;
      if (!isFunnelId(value)) return refuse(400, 'invalid_input', `${name} must be an id`);
      return value;
    };
    const bindingId = optionalId('binding_id');
    if (bindingId && typeof bindingId !== 'string') return bindingId;
    const epicId = optionalId('funnel_epic_id');
    if (epicId && typeof epicId !== 'string') return epicId;
    const jobId = optionalId('ad_job_id');
    if (jobId && typeof jobId !== 'string') return jobId;

    const extras: Record<string, unknown> = { revision: c.revision };
    for (const field of ['build_state', 'provider_delivery_state', 'experiment_state', 'offer_name', 'visitor_temperature', 'origin'] as const) {
      if (c[field] !== undefined) extras[field] = c[field];
    }
    return {
      ok: true,
      run_id: c.run_id as string,
      campaign_run_id: c.run_id as string,
      request_key: eventId,
      location_id: c.location_id as string,
      workspace_id: c.workspace_id as string,
      binding_id: bindingId,
      funnel_epic_id: epicId,
      ad_job_id: jobId,
      offer_revision: c.offer_revision,
      goal: c.goal === undefined ? null : (c.goal as string),
      working_mode: c.working_mode,
      authority,
      revision: c.revision,
      extras,
      named: { binding_id: body.binding_id !== undefined, funnel_epic_id: body.funnel_epic_id !== undefined, ad_job_id: body.ad_job_id !== undefined, offer_revision: true, goal: true, working_mode: true, workspace_id: true },
    };
  }

  // Flat registration shape.
  const declaredCompany = body.client_id ?? body.company_id;
  if (declaredCompany !== undefined && declaredCompany !== null) {
    if (typeof declaredCompany !== 'string' || !isFunnelId(declaredCompany)) {
      return refuse(400, 'invalid_input', 'client_id must be an id');
    }
    if (declaredCompany !== companyId) return refuse(403, 'scope_mismatch', 'client_id is outside the caller scope');
  }
  if (!isFunnelId(body.run_id)) return refuse(400, 'invalid_input', 'run_id is required and must be an id');
  if (!isFunnelId(body.request_key)) return refuse(400, 'invalid_input', 'request_key is required and must be an id');
  if (!isFunnelId(body.location_id)) return refuse(400, 'invalid_input', 'location_id is required and must be an id');

  let workspaceId: string | null = null;
  if (body.workspace_id !== undefined && body.workspace_id !== null) {
    const ws = workspaceScope(body.workspace_id, companyId);
    if (!ws.ok) return refuse(ws.status, ws.status === 403 ? 'scope_mismatch' : 'invalid_input', ws.detail);
    workspaceId = ws.workspaceId;
  }
  const optionalId = (name: string): string | null | Failure => {
    const value = body[name];
    if (value === undefined || value === null) return null;
    if (!isFunnelId(value)) return refuse(400, 'invalid_input', `${name} must be an id`);
    return value;
  };
  const bindingId = optionalId('binding_id');
  if (bindingId && typeof bindingId !== 'string') return bindingId;
  const epicId = optionalId('funnel_epic_id');
  if (epicId && typeof epicId !== 'string') return epicId;
  const jobId = optionalId('ad_job_id');
  if (jobId && typeof jobId !== 'string') return jobId;
  const rawCampaignRunId = body.campaign_run_id === undefined || body.campaign_run_id === null
    ? body.run_id
    : body.campaign_run_id;
  if (!isFunnelId(rawCampaignRunId)) return refuse(400, 'invalid_input', 'campaign_run_id must be an id');
  if (rawCampaignRunId.includes(':')) return refuse(400, 'invalid_input', 'campaign_run_id cannot contain a colon');
  const campaignRunId: string = rawCampaignRunId;

  let offerRevision: number | null = null;
  if (body.offer_revision !== undefined && body.offer_revision !== null) {
    if (!isPosInt(body.offer_revision)) return refuse(400, 'invalid_input', 'offer_revision must be a positive integer');
    offerRevision = body.offer_revision;
  }
  let goal: string | null = null;
  if (body.goal !== undefined && body.goal !== null) {
    if (!isLine(body.goal)) return refuse(400, 'invalid_input', 'goal must be one plain line');
    goal = body.goal;
  }
  let workingMode = 'do_it_for_me';
  if (body.working_mode !== undefined) {
    if (!inList(WORKING_MODES, body.working_mode)) {
      return refuse(400, 'invalid_input', `working_mode must be one of ${WORKING_MODES.join(', ')}`);
    }
    workingMode = body.working_mode;
  }
  let revision = 1;
  if (body.revision !== undefined) {
    if (!isPosInt(body.revision)) return refuse(400, 'invalid_input', 'revision must be a positive integer');
    revision = body.revision;
  }
  let payload: Record<string, unknown> = {};
  if (body.payload !== undefined) {
    if (!isFunnelObject(body.payload)) return refuse(400, 'invalid_input', 'payload must be an object');
    payload = body.payload;
  }
  const extras: Record<string, unknown> = { ...payload, revision };

  return {
    ok: true,
    run_id: body.run_id,
    campaign_run_id: campaignRunId,
    request_key: body.request_key,
    location_id: body.location_id,
    workspace_id: workspaceId,
    binding_id: bindingId,
    funnel_epic_id: epicId,
    ad_job_id: jobId,
    offer_revision: offerRevision,
    goal,
    working_mode: workingMode,
    authority,
    revision,
    extras,
    named: {
      binding_id: body.binding_id !== undefined,
      funnel_epic_id: body.funnel_epic_id !== undefined,
      ad_job_id: body.ad_job_id !== undefined,
      offer_revision: body.offer_revision !== undefined,
      goal: body.goal !== undefined,
      working_mode: body.working_mode !== undefined,
      workspace_id: body.workspace_id !== undefined,
    },
  };
}

interface RunRow {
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
}

/** The extras stored in payload_json: F51's register wraps them under `payload`; our updates write them directly. */
function extrasOf(row: Pick<RunRow, 'payload_json'>): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (isFunnelObject(parsed)) {
      return isFunnelObject(parsed.payload) ? parsed.payload : parsed;
    }
  } catch {
    /* fall through to empty */
  }
  return {};
}

function coreOf(run: {
  run_id: string; campaign_run_id: string; location_id: string; workspace_id: string | null;
  binding_id: string | null; funnel_epic_id: string | null; ad_job_id: string | null;
  offer_revision: number | null; goal: string | null; working_mode: string; authority: string;
  extras: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    run_id: run.run_id,
    campaign_run_id: run.campaign_run_id,
    location_id: run.location_id,
    workspace_id: run.workspace_id,
    binding_id: run.binding_id,
    funnel_epic_id: run.funnel_epic_id,
    ad_job_id: run.ad_job_id,
    offer_revision: run.offer_revision,
    goal: run.goal,
    working_mode: run.working_mode,
    authority: run.authority,
    extras: run.extras,
  };
}

export async function POST(request: NextRequest) {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const { caller } = auth;

  const rawBody = await request.text();
  if (!verifyWebhookSignature(request.headers.get('x-webhook-signature'), rawBody)) {
    return NextResponse.json({ ok: false, error: 'invalid_signature' }, { status: 401 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_input', detail: 'Invalid JSON body' }, { status: 400 });
  }
  if (!isFunnelObject(parsed)) {
    return NextResponse.json({ ok: false, error: 'invalid_input', detail: 'body must be an object' }, { status: 400 });
  }

  const normalized = normalizeRegistration(parsed, caller.companyId);
  if (!normalized.ok) {
    return NextResponse.json({ ok: false, error: normalized.error, detail: normalized.detail }, { status: normalized.status });
  }
  const n = normalized;
  const scope: FunnelScope = { companyId: caller.companyId, locationId: n.location_id };

  // An existing run of this company (same run_id or campaign_run_id): replay, revision update or conflict.
  const existing = queryOne<RunRow>(
    `SELECT * FROM funnel_runs
      WHERE company_id = ? AND (run_id = ? OR campaign_run_id = ?)
      ORDER BY created_at ASC LIMIT 1`,
    [caller.companyId, n.run_id, n.campaign_run_id],
  );
  if (existing) {
    if (existing.location_id !== n.location_id) {
      return NextResponse.json(
        { ok: false, error: 'scope_mismatch', detail: 'this run belongs to another location' },
        { status: 409 },
      );
    }
    if (existing.request_key !== n.request_key) {
      return NextResponse.json(
        { ok: false, error: 'conflict', detail: 'this campaign is already registered under another request key' },
        { status: 409 },
      );
    }
    const oldCore = coreOf({
      run_id: existing.run_id,
      campaign_run_id: existing.campaign_run_id,
      location_id: existing.location_id,
      workspace_id: existing.workspace_id,
      binding_id: existing.binding_id,
      funnel_epic_id: existing.funnel_epic_id,
      ad_job_id: existing.ad_job_id,
      offer_revision: existing.offer_revision,
      goal: existing.goal,
      working_mode: existing.working_mode,
      authority: existing.authority ?? 'box',
      extras: extrasOf(existing),
    });
    const newCore = coreOf({ ...n });
    if (canonicalJson(oldCore) === canonicalJson(newCore)) {
      const run = readFunnelRun(scope, existing.campaign_run_id);
      return NextResponse.json(
        { ok: true, replayed: true, run, revision: typeof n.extras.revision === 'number' ? n.extras.revision : 1 },
        { status: 200 },
      );
    }
    const storedRevision = typeof extrasOf(existing).revision === 'number' ? (extrasOf(existing).revision as number) : 1;
    if (n.revision <= storedRevision) {
      return NextResponse.json(
        { ok: false, error: 'conflict', detail: 'a changed payload cannot reuse an existing request key' },
        { status: 409 },
      );
    }
    // A new revision of the same campaign: update the projection, keep what was not named.
    const merged = {
      workspace_id: n.named.workspace_id && n.workspace_id ? n.workspace_id : existing.workspace_id,
      binding_id: n.named.binding_id ? n.binding_id : existing.binding_id,
      funnel_epic_id: n.named.funnel_epic_id ? n.funnel_epic_id : existing.funnel_epic_id,
      ad_job_id: n.named.ad_job_id ? n.ad_job_id : existing.ad_job_id,
      offer_revision: n.named.offer_revision ? n.offer_revision : existing.offer_revision,
      goal: n.named.goal ? n.goal : existing.goal,
      working_mode: n.named.working_mode ? n.working_mode : existing.working_mode,
    };
    const payloadJson = canonicalJson(n.extras);
    const payloadSha = sha256Hex(payloadJson);
    run(
      `UPDATE funnel_runs
          SET workspace_id = ?, binding_id = ?, funnel_epic_id = ?, ad_job_id = ?, offer_revision = ?, goal = ?,
              working_mode = ?, authority = ?, payload_sha256 = ?, payload_json = ?, updated_at = ?
        WHERE company_id = ? AND campaign_run_id = ?`,
      [
        merged.workspace_id,
        merged.binding_id,
        merged.funnel_epic_id,
        merged.ad_job_id,
        merged.offer_revision,
        merged.goal,
        merged.working_mode,
        n.authority,
        payloadSha,
        payloadJson,
        new Date().toISOString(),
        caller.companyId,
        existing.campaign_run_id,
      ],
    );
    const runRecord = readFunnelRun(scope, existing.campaign_run_id);
    return NextResponse.json({ ok: true, replayed: false, updated: true, run: runRecord, revision: n.revision }, { status: 200 });
  }

  const input: RegisterFunnelRunInput = {
    run_id: n.run_id,
    request_key: n.request_key,
    campaign_run_id: n.campaign_run_id,
    funnel_epic_id: n.funnel_epic_id,
    ad_job_id: n.ad_job_id,
    workspace_id: n.workspace_id,
    binding_id: n.binding_id,
    offer_revision: n.offer_revision,
    goal: n.goal,
    working_mode: n.working_mode,
    authority: n.authority,
    payload: n.extras,
  };
  const result = registerFunnelRun(scope, input);
  if (!result.ok) {
    const status = result.error === 'conflict' ? 409 : result.error === 'invalid_authority' ? 422 : 400;
    return NextResponse.json({ ok: false, error: result.error, detail: result.detail }, { status });
  }
  const runRecord = findRunForCompany(caller.companyId, result.value.campaign_run_id) ?? result.value;
  return NextResponse.json(
    { ok: true, replayed: result.replayed, run: runRecord as FunnelRun, revision: n.revision },
    { status: result.replayed ? 200 : 201 },
  );
}
