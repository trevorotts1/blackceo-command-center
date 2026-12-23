/**
 * _lib.ts (F52) — helpers shared by the five funnel-runs routes. Not a route.
 *
 * Authentication is the one rule for all five: a verified tenant identity from
 * resolveTenantContext that is either the operator bearer (`operator:api`) or
 * the tenant's registered owner (the same registered-owner rule the approval
 * decision uses: registeredClientIdentity). Nobody else; a missing credential
 * fails closed. Every record is then scoped by the verified company id and the
 * location stored on the run; caller-supplied ids are checked against that scope.
 *
 * Queued commands live in the existing `events` table (type `funnel_command`,
 * metadata = the Command record + its request key), the way K01 keeps its board
 * markers there: no new schema and no second queue.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { dictOf, latestEvent } from '@/components/funnel-runs/records';
import { queryAll, queryOne, run } from '@/lib/db';
import { resolveTenantContext, TenantAccessError, type TenantContext } from '@/lib/auth/tenant-context';
import { registeredClientIdentity } from '@/lib/launch-approvals';
import { listFunnelEvents, readFunnelRun, type FunnelEvent, type FunnelRun, type FunnelScope } from '@/lib/funnel-runs';
import {
  FUNNEL_APP_TURNED_ON,
  funnelOpenPath,
} from '@/lib/funnel-surfaces';
import {
  checkFunnelCommandInputs,
  funnelCommandTarget,
  isFunnelCommand,
  isFunnelId,
  isFunnelObject,
  FUNNEL_OBJECT_KINDS,
  type FunnelCommandName,
} from '@/lib/funnel-commands';

export interface Caller {
  ctx: TenantContext;
  companyId: string;
  /** The registered owner identity behind this caller, or null for the operator bearer. */
  ownerId: string | null;
  bearer: boolean;
}

/**
 * The one authentication check. Fails closed: no verified identity, an
 * unregistered subject and a wrong bearer all get 403 and nothing is read or written.
 */
export async function authenticate(request: NextRequest): Promise<{ caller: Caller } | { response: NextResponse }> {
  let ctx: TenantContext;
  try {
    ctx = await resolveTenantContext(request);
  } catch (err) {
    if (err instanceof TenantAccessError) {
      return { response: NextResponse.json({ error: 'tenant_identity_required' }, { status: 403 }) };
    }
    throw err;
  }
  const bearer = ctx.subject === 'operator:api';
  const ownerId = bearer ? null : registeredClientIdentity(ctx);
  if (!bearer && !ownerId) {
    return { response: NextResponse.json({ error: 'owner_or_bearer_required' }, { status: 403 }) };
  }
  const companyId = typeof ctx.companyId === 'string' ? ctx.companyId.trim() : '';
  if (!companyId) {
    return { response: NextResponse.json({ error: 'tenant_identity_required' }, { status: 403 }) };
  }
  return { caller: { ctx, companyId, ownerId, bearer } };
}

/** The same optional per-route HMAC the producer ingests use (no-op when WEBHOOK_SECRET is unset). */
export function verifyWebhookSignature(signature: string | null, rawBody: string): boolean {
  const webhookSecret = process.env.WEBHOOK_SECRET;
  if (!webhookSecret) return true;
  if (!signature) return false;
  const got = Buffer.from(signature);
  const expected = Buffer.from(createHmac('sha256', webhookSecret).update(rawBody).digest('hex'));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Deterministic JSON: object keys sorted, undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The run inside the caller's company, or null (another company's run id reads the same as absent). */
export function findRunForCompany(companyId: string, id: string): FunnelRun | null {
  if (!isFunnelId(id)) return null;
  const row = queryOne<{ campaign_run_id: string; location_id: string }>(
    `SELECT campaign_run_id, location_id FROM funnel_runs
      WHERE company_id = ? AND (run_id = ? OR campaign_run_id = ? OR ? = company_id || ':' || run_id)
      ORDER BY created_at ASC LIMIT 1`,
    [companyId, id, id, id],
  );
  if (!row) return null;
  return readFunnelRun({ companyId, locationId: row.location_id }, row.campaign_run_id);
}

/** A workspace id against the caller's company: 400 when malformed, 403 when another company owns it. */
export function workspaceScope(
  candidate: unknown,
  companyId: string,
): { ok: true; workspaceId: string } | { ok: false; status: number; detail: string } {
  if (typeof candidate !== 'string' || !isFunnelId(candidate)) {
    return { ok: false, status: 400, detail: 'workspace_id must be an id' };
  }
  const row = queryOne<{ company_id: string | null }>('SELECT company_id FROM workspaces WHERE id = ?', [candidate]);
  if (row && row.company_id && row.company_id !== companyId) {
    return { ok: false, status: 403, detail: 'workspace_id belongs to another company' };
  }
  return { ok: true, workspaceId: candidate };
}

// ---------------------------------------------------------------------------
// Queued commands (the durable queue for POST /api/funnel-runs/{id}/actions)
// ---------------------------------------------------------------------------

export interface FunnelCommandRecord {
  schema_version: '1.0';
  client_id: string;
  workspace_id: string;
  location_id: string;
  run_id: string;
  command_id: string;
  request_key: string;
  source_channel: 'command_center';
  principal: { kind: 'owner' | 'agent'; id: string };
  binding_id: string;
  action: FunnelCommandName;
  target: { kind: string; id: string; revision?: number };
  expected_revision: number;
  inputs: Record<string, unknown>;
  approval_refs: string[];
}

export interface QueuedCommandMeta {
  company_id: string;
  location_id: string;
  run_id: string;
  request_key: string;
  action: string;
  fingerprint: string;
  command: FunnelCommandRecord;
}

/**
 * The commands recorded for this run that no step event has answered yet:
 * a step event carrying the command's id (command_id) takes it off the list.
 */
export function pendingCommandsFor(companyId: string, locationId: string, runId: string): FunnelCommandRecord[] {
  const rows = queryAll<{ metadata: string | null }>(
    `SELECT metadata FROM events
      WHERE type = 'funnel_command' AND metadata IS NOT NULL AND json_valid(metadata)
        AND json_extract(metadata, '$.company_id') = ?
        AND json_extract(metadata, '$.location_id') = ?
        AND json_extract(metadata, '$.run_id') = ?
      ORDER BY created_at ASC, rowid ASC`,
    [companyId, locationId, runId],
  );
  const answered = new Set(
    queryAll<{ command_id: string }>(
      `SELECT DISTINCT command_id FROM funnel_events
        WHERE company_id = ? AND location_id = ? AND run_id = ? AND event_type = 'step' AND command_id IS NOT NULL`,
      [companyId, locationId, runId],
    ).map((row) => row.command_id),
  );
  const pending: FunnelCommandRecord[] = [];
  for (const row of rows) {
    try {
      const meta = JSON.parse(String(row.metadata)) as { command?: FunnelCommandRecord };
      if (meta && meta.command && !answered.has(meta.command.command_id)) pending.push(meta.command);
    } catch {
      /* a malformed row is ignored, never a crash */
    }
  }
  return pending;
}

export function findQueuedCommandByKey(companyId: string, requestKey: string): QueuedCommandMeta | null {
  const row = queryOne<{ metadata: string }>(
    `SELECT metadata FROM events
      WHERE type = 'funnel_command' AND metadata IS NOT NULL AND json_valid(metadata)
        AND json_extract(metadata, '$.company_id') = ? AND json_extract(metadata, '$.request_key') = ?
      ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    [companyId, requestKey],
  );
  if (!row) return null;
  try {
    return JSON.parse(row.metadata) as QueuedCommandMeta;
  } catch {
    return null;
  }
}

/** One row per company and request key, in one statement: a repeat writes nothing and the first one stays. */
export function recordQueuedCommand(meta: QueuedCommandMeta): void {
  const now = new Date().toISOString();
  run(
    `INSERT INTO events (id, type, agent_id, task_id, message, metadata, created_at)
     SELECT ?, 'funnel_command', NULL, NULL, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM events
         WHERE type = 'funnel_command' AND metadata IS NOT NULL AND json_valid(metadata)
           AND json_extract(metadata, '$.company_id') = ? AND json_extract(metadata, '$.request_key') = ?)`,
    [meta.command.command_id, `${meta.action} queued`, JSON.stringify(meta), now, meta.company_id, meta.request_key],
  );
}

export type PreparedCommand =
  | { ok: true; command: FunnelCommandRecord; fingerprint: string }
  | { ok: false; status: number; error: string; detail: string };

const fail = (status: number, error: string, detail: string): PreparedCommand => ({ ok: false, status, error, detail });

/**
 * Turn an actions-route body into one checked Command record for this run and
 * caller. Nothing is written here; a refusal names the first problem.
 */
export function prepareFunnelCommand(caller: Caller, run: FunnelRun, body: unknown): PreparedCommand {
  if (!isFunnelObject(body)) return fail(400, 'invalid_input', 'body must be an object');

  if (typeof body.action !== 'string' || !body.action.trim()) return fail(400, 'invalid_input', 'action is required');
  if (!isFunnelCommand(body.action)) {
    return fail(422, 'unsupported', `Command Center does not queue ${body.action}; it is not one of the no-model commands`);
  }
  const action = body.action;
  const inputs = body.inputs === undefined ? {} : body.inputs;
  const inputProblem = checkFunnelCommandInputs(action, inputs);
  if (inputProblem) return fail(400, 'invalid_input', inputProblem);
  const checkedInputs = inputs as Record<string, unknown>;

  if (body.source_channel !== undefined && body.source_channel !== 'command_center') {
    return fail(400, 'invalid_input', 'commands recorded through this route are Command Center commands (source_channel command_center)');
  }

  const expectedRevision = body.expected_revision === undefined ? 0 : body.expected_revision;
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return fail(400, 'invalid_input', 'expected_revision must be a non-negative integer');
  }

  let approvalRefs: string[] = [];
  if (body.approval_refs !== undefined) {
    if (!Array.isArray(body.approval_refs) || !body.approval_refs.every(isFunnelId)) {
      return fail(400, 'invalid_input', 'approval_refs must be an array of ids');
    }
    if (new Set(body.approval_refs).size !== body.approval_refs.length) {
      return fail(400, 'invalid_input', 'approval_refs must not repeat an id');
    }
    approvalRefs = [...(body.approval_refs as string[])];
  }

  let target: { kind: string; id: string; revision?: number } | null;
  if (body.target === undefined || body.target === null) {
    target = funnelCommandTarget(action, run.run_id, checkedInputs);
    if (!target) return fail(400, 'invalid_input', `cannot work out the target of ${action} from its inputs`);
  } else {
    if (!isFunnelObject(body.target)) return fail(400, 'invalid_input', 'target must be {kind, id}');
    const targetKeys = Object.keys(body.target).filter((k) => !['kind', 'id', 'revision'].includes(k));
    if (targetKeys.length > 0) return fail(400, 'invalid_input', `target has an unexpected field ${targetKeys[0]}`);
    if (!(FUNNEL_OBJECT_KINDS as readonly unknown[]).includes(body.target.kind)) {
      return fail(400, 'invalid_input', 'target.kind is not an object kind');
    }
    if (!isFunnelId(body.target.id)) return fail(400, 'invalid_input', 'target.id must be an id');
    if (body.target.revision !== undefined && !(Number.isInteger(body.target.revision) && (body.target.revision as number) >= 1)) {
      return fail(400, 'invalid_input', 'target.revision must be a positive integer');
    }
    target = {
      kind: body.target.kind as string,
      id: body.target.id,
      ...(body.target.revision !== undefined ? { revision: body.target.revision as number } : {}),
    };
  }

  let requestKey: string;
  if (body.request_key === undefined || body.request_key === null) {
    requestKey = `cmd-${randomUUID()}`;
  } else if (isFunnelId(body.request_key)) {
    requestKey = body.request_key;
  } else {
    return fail(400, 'invalid_input', 'request_key must be an id');
  }

  // Workspace: the run's own, else the body's; a body value never moves the scope.
  let workspaceId = run.workspace_id;
  if (body.workspace_id !== undefined && body.workspace_id !== null) {
    const scoped = workspaceScope(body.workspace_id, caller.companyId);
    if (!scoped.ok) return fail(scoped.status, scoped.status === 403 ? 'scope_mismatch' : 'invalid_input', scoped.detail);
    if (workspaceId && body.workspace_id !== workspaceId) {
      return fail(403, 'scope_mismatch', 'workspace_id does not match the run');
    }
    workspaceId = scoped.workspaceId;
  }
  if (!workspaceId) return fail(400, 'missing_prerequisite', 'this run has no workspace_id; register it with one');

  // Binding: the run's own, else the body's; the same binding the run was registered with.
  let bindingId = run.binding_id;
  if (body.binding_id !== undefined && body.binding_id !== null) {
    if (!isFunnelId(body.binding_id)) return fail(400, 'invalid_input', 'binding_id must be an id');
    if (bindingId && body.binding_id !== bindingId) {
      return fail(403, 'scope_mismatch', 'binding_id does not match the run');
    }
    bindingId = body.binding_id;
  }
  if (!bindingId) {
    return fail(400, 'missing_prerequisite', 'this run has no binding_id; register it with one or send binding_id with the action');
  }

  // An opaque principal id, never a person's e-mail address.
  const principal: FunnelCommandRecord['principal'] = caller.ownerId
    ? { kind: 'owner', id: `owner:${sha256Hex(caller.ownerId).slice(0, 24)}` }
    : { kind: 'agent', id: 'operator:api' };

  const command: FunnelCommandRecord = {
    schema_version: '1.0',
    client_id: caller.companyId,
    workspace_id: workspaceId,
    location_id: run.location_id,
    run_id: run.run_id,
    command_id: `cmd-${randomUUID()}`,
    request_key: requestKey,
    source_channel: 'command_center',
    principal,
    binding_id: bindingId,
    action,
    target,
    expected_revision: expectedRevision,
    inputs: checkedInputs,
    approval_refs: approvalRefs,
  };
  const { command_id: _generated, ...content } = command;
  const fingerprint = sha256Hex(canonicalJson(content));
  return { ok: true, command, fingerprint };
}

// ---------------------------------------------------------------------------
// The run view
// ---------------------------------------------------------------------------

function isWorkingMode(value: unknown): value is 'do_it_for_me' | 'drive_it_myself' {
  return value === 'do_it_for_me' || value === 'drive_it_myself';
}

export interface RunViewBody {
  mode: 'do_it_for_me' | 'drive_it_myself' | null;
  pending_actions: FunnelCommandRecord[];
  app: boolean;
  open_path: string | null;
  events: FunnelEvent[];
}

/**
 * The frozen `run_view` shape F02 reads from the read route: mode, pending_actions,
 * app and open_path (taken from src/lib/funnel-surfaces.ts) and the run's events,
 * all of them or only those after `after`.
 */
export function buildRunView(scope: FunnelScope, run: FunnelRun, after: string | null): RunViewBody {
  const all = listFunnelEvents(scope, run.run_id);
  const events = after ? listFunnelEvents(scope, run.run_id, { after }) : all;
  // The latest by event time; events are stored as they arrive, so the last one stored can be an older one.
  const told = latestEvent(all.filter((e) => isWorkingMode(dictOf(e.body).working_mode)), 'mode');
  const mode = told ? dictOf(told.body).working_mode : run.working_mode;
  return {
    mode: isWorkingMode(mode) ? mode : null,
    pending_actions: pendingCommandsFor(scope.companyId, scope.locationId, run.run_id),
    app: FUNNEL_APP_TURNED_ON,
    open_path: funnelOpenPath(run.run_id),
    events,
  };
}
