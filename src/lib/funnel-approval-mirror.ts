/**
 * F121 — Command Center: the approvals mirror (CC5).
 *
 * For an app-on company the app is the one authority for approvals. This module
 * mirrors one app approval (the frozen `approval` shape of the app contract) into
 * Command Center:
 *
 *   1. `funnel_approvals` — F51's client-scoped approval projection; and
 *   2. `approval_requests` — the approvals inbox row. The existing "waiting on
 *      you" list (src/lib/attention.ts) reads that same row, so one app approval
 *      makes exactly one inbox row and one waiting-on-you row.
 *
 * A decision made here is sent to the app once, with a fresh 60-second pass
 * minted for the signed-in registered owner. The row becomes approved or
 * declined only after the app answers with the decided approval. When the app
 * cannot be reached the row stays open and its note says so. A decision the app
 * already holds is mirrored as decided and can never be decided a second time.
 * Nothing here calls a live service: tests use a stand-in fetch and a throwaway DB.
 */
import { createHash } from 'node:crypto';
import { queryOne, run, transaction } from '@/lib/db';
import {
  resolveTenantContext,
  TenantAccessError,
  tenantRegistryIdentities,
  type TenantContext,
} from '@/lib/auth/tenant-context';
import {
  canonicalJson,
  createFunnelStudioPass,
  loadFunnelStudioPairing,
  ownerIdForIdentity,
  registeredFunnelStudioOwner,
  FunnelStudioError,
  type FunnelStudioPairing,
  type FunnelStudioPass,
} from '@/lib/funnel-studio-pair';
import { getFunnelApproval, recordFunnelApproval } from '@/lib/funnel-runs';
import { MIRROR_REQUESTED_BY, type ApprovalRequest } from '@/lib/approval-requests';
import { parsePlanAnswers, type PlanAnswers } from '@/lib/launch-approvals';

export { MIRROR_REQUESTED_BY };

/** The label of the link the owner sees on a mirrored approval. */
export const MIRROR_LINK_LABEL = 'Open in Funnel Studio';

/** Shown on an open row when the app cannot be reached. */
export const APP_UNREACHABLE_NOTE = 'Funnel Studio cannot be reached right now. Try again in a few minutes.';
/** Shown on an open row when the app answered without confirming a decision. */
export const APP_UNCONFIRMED_NOTE = 'Funnel Studio has not confirmed this decision yet. Try again in a few minutes.';
/** Shown on an open row when this box is unpaired or its key is missing. */
export const APP_NOT_CONNECTED_NOTE = 'Funnel Studio is not connected.';

export const MIRROR_DECISIONS = ['approve', 'decline'] as const;
export type MirrorDecision = (typeof MIRROR_DECISIONS)[number];

const DECISION_TIMEOUT_MS = 15_000;

/**
 * The app endpoint that accepts a mirror decision, carrying a fresh pass for
 * the signed-in owner. F107 owns this route on the app side.
 */
export function mirrorDecisionEndpoint(approvalId: string): string {
  return `/api/approvals/${encodeURIComponent(approvalId)}/decision`;
}

/** A stable request key per approval and decision, so a retry is never a second send. */
export function mirrorDecisionRequestKey(approvalId: string, decision: MirrorDecision): string {
  return 'mirror-' + createHash('sha256').update(`${approvalId}|${decision}`).digest('hex').slice(0, 32);
}

const ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const TIME_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\dZ$/;
// The engine counts whole characters, so these do too (the `u` flag): an emoji is one, not two.
const LINE_PATTERN = /^[^\r\n]{1,300}$/u;
const PLAN_PATTERN = /^[^\r\n]{1,2500}$/u;
const ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const HTTPS_PATTERN = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

const APPROVAL_KINDS = [
  'plan_build', 'paid_asset_budget', 'publish', 'automation_write',
  'traffic_routing', 'paid_launch', 'report_delivery',
] as const;
const APPROVAL_STATUSES = ['pending', 'approved', 'changes_requested', 'revoked', 'superseded', 'expired'] as const;
const DECIDED_IN = ['chat', 'command_center', 'terminal', 'app'] as const;
const OBJECT_KINDS = [
  'campaign', 'offer', 'audience_plan', 'destination', 'page', 'code_block', 'form', 'field', 'tag', 'workflow',
  'ad_set', 'creative', 'picture', 'quiz', 'question', 'report', 'experiment', 'decision', 'approval', 'release',
  'binding', 'budget', 'funnel', 'contact_record', 'job',
] as const;
const LOOK_RESULTS = ['passed', 'round 2 of 3', 'blocked', 'not looked at'] as const;
const APPROVAL_KEYS = [
  'approval_id', 'company_id', 'location_id', 'run_id', 'request', 'status',
  'decided_by', 'decided_at', 'decided_in', 'publish_detail',
] as const;
const REQUEST_KEYS = ['kind', 'action', 'object', 'plan', 'audience', 'amount', 'expires_at', 'undo'] as const;

/** The one status approval_requests can hold for a declined app approval. */
const DECLINED_ROW_STATUS = 'changes_requested';
/** A past expiry marks a closed app approval the inbox schema has no word for. */
const CLOSED_EXPIRY = '1970-01-01T00:00:00Z';

export interface AppApprovalObjectRef {
  kind: string;
  id: string;
  revision?: number;
}

export interface AppApprovalRequest {
  kind: (typeof APPROVAL_KINDS)[number];
  action: string;
  object: AppApprovalObjectRef;
  plan: string;
  audience: string;
  amount: { amount_minor: number; currency: string } | null;
  expires_at: string;
  undo: string;
  /** The owner's two answers for a drafted follow-up; only a plan_build request carries them. */
  plan_answers?: PlanAnswers;
}

export interface AppApprovalVersion {
  version: 'A' | 'B';
  version_name: string;
  look: (typeof LOOK_RESULTS)[number];
  look_lines: string[];
  narrow_picture_ref: string | null;
  wide_picture_ref: string | null;
  measured_checks: Array<{ check_name: string; passed: boolean; detail: string | null }>;
}

export interface AppApprovalPublishDetail {
  pages: Array<{
    page_id: string;
    page_name: string;
    address: string | null; // the page's live address; null while it is not known yet
    split: string | null;
    versions: AppApprovalVersion[];
  }>;
}

export interface AppApproval {
  approval_id: string;
  company_id: string;
  location_id: string;
  run_id: string;
  request: AppApprovalRequest;
  status: (typeof APPROVAL_STATUSES)[number];
  decided_by: { kind: 'owner'; id: string } | null;
  decided_at: string | null;
  decided_in: (typeof DECIDED_IN)[number] | null;
  publish_detail: AppApprovalPublishDetail | null;
}

export interface MirrorResult {
  status: number;
  payload: Record<string, unknown>;
}

export interface MirrorOptions {
  /** Required only on a shared box; a single-tenant box resolves its own. */
  tenantId?: string;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

interface ApprovalRequestRow {
  request_id: string;
  tenant_id: string;
  kind: string;
  location_id: string;
  action: string;
  object_key: string;
  plan_sha256: string;
  cap_minor: number | null;
  currency: string | null;
  plan_answers: string | null;
  title: string;
  summary: string;
  preview_json: string;
  requested_by: string;
  status: string;
  expires_at: string;
  valid_until: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decision_note: string | null;
  approval_id: string | null;
}

type Dict = Record<string, unknown>;

function isObj(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && TIME_PATTERN.test(value);
}

function isLine(value: unknown): value is string {
  return typeof value === 'string' && LINE_PATTERN.test(value);
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function onlyKeys(obj: Dict, keys: readonly string[]): string | null {
  const extra = Object.keys(obj).find((key) => !keys.includes(key));
  return extra ? `unexpected field ${extra}` : null;
}

function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function refuse(status: number, error: string, detail?: string): MirrorResult {
  return { status, payload: detail ? { error, detail } : { error } };
}

// ---------------------------------------------------------------------------
// The frozen `approval` shape (docs/CONTRACT.md section 6)
// ---------------------------------------------------------------------------

function validatePublishDetail(raw: unknown): string | null {
  if (!isObj(raw)) return 'publish_detail must be an object or null';
  const wrong = onlyKeys(raw, ['pages']);
  if (wrong) return `publish_detail: ${wrong}`;
  if (!Array.isArray(raw.pages)) return 'publish_detail.pages must be an array';
  for (const page of raw.pages) {
    if (!isObj(page)) return 'publish_detail.pages must hold objects';
    const pageWrong = onlyKeys(page, ['page_id', 'page_name', 'address', 'split', 'versions']);
    if (pageWrong) return `publish_detail page: ${pageWrong}`;
    if (!isId(page.page_id) || !isLine(page.page_name)) return 'publish_detail page needs page_id and page_name';
    if (page.address !== null && (typeof page.address !== 'string' || !HTTPS_PATTERN.test(page.address))) {
      return 'publish_detail page.address must be an https address or null';
    }
    if (page.split !== null && !isLine(page.split)) return 'publish_detail page.split must be one plain line or null';
    if (!Array.isArray(page.versions) || page.versions.length < 1 || page.versions.length > 2) {
      return 'publish_detail page.versions must hold one or two versions';
    }
    for (const version of page.versions) {
      if (!isObj(version)) return 'publish_detail version must be an object';
      const vWrong = onlyKeys(version, [
        'version', 'version_name', 'look', 'look_lines', 'narrow_picture_ref', 'wide_picture_ref', 'measured_checks',
      ]);
      if (vWrong) return `publish_detail version: ${vWrong}`;
      if (version.version !== 'A' && version.version !== 'B') return 'publish_detail version.version must be A or B';
      if (!isLine(version.version_name)) return 'publish_detail version_name must be one plain line';
      if (!isOneOf(LOOK_RESULTS, version.look)) return 'publish_detail version.look is not a known look result';
      if (!Array.isArray(version.look_lines) || !version.look_lines.every(isLine)) {
        return 'publish_detail version.look_lines must be plain lines';
      }
      if (version.narrow_picture_ref !== null && !isId(version.narrow_picture_ref)) {
        return 'publish_detail version.narrow_picture_ref must be an id or null';
      }
      if (version.wide_picture_ref !== null && !isId(version.wide_picture_ref)) {
        return 'publish_detail version.wide_picture_ref must be an id or null';
      }
      if (!Array.isArray(version.measured_checks)) return 'publish_detail version.measured_checks must be an array';
      for (const check of version.measured_checks) {
        if (!isObj(check)) return 'publish_detail measured check must be an object';
        const cWrong = onlyKeys(check, ['check_name', 'passed', 'detail']);
        if (cWrong) return `publish_detail measured check: ${cWrong}`;
        if (!isLine(check.check_name) || typeof check.passed !== 'boolean') {
          return 'publish_detail measured check needs check_name and passed';
        }
        if (check.detail !== null && !isLine(check.detail)) {
          return 'publish_detail measured check.detail must be one plain line or null';
        }
      }
    }
  }
  return null;
}

function validateRequest(raw: unknown): string | null {
  if (!isObj(raw)) return 'request must be an object';
  for (const key of REQUEST_KEYS) if (!(key in raw)) return `request.${key} is required`;
  const wrong = onlyKeys(raw, [...REQUEST_KEYS, 'plan_answers']);
  if (wrong) return `request: ${wrong}`;
  if (!isOneOf(APPROVAL_KINDS, raw.kind)) return `request.kind must be one of ${APPROVAL_KINDS.join(', ')}`;
  if (typeof raw.action !== 'string' || !ACTION_PATTERN.test(raw.action)) {
    return 'request.action must be a dotted action name';
  }
  if (!isObj(raw.object)) return 'request.object must be an object';
  const objWrong = onlyKeys(raw.object, ['kind', 'id', 'revision']);
  if (objWrong) return `request.object: ${objWrong}`;
  if (!isOneOf(OBJECT_KINDS, raw.object.kind)) return 'request.object.kind is not a known object kind';
  if (!isId(raw.object.id)) return 'request.object.id must be an id';
  if (raw.object.revision !== undefined && !(Number.isInteger(raw.object.revision) && (raw.object.revision as number) >= 1)) {
    return 'request.object.revision must be a positive integer';
  }
  if (typeof raw.plan !== 'string' || !PLAN_PATTERN.test(raw.plan)) {
    return 'request.plan must be one plain line of at most 2500 characters';
  }
  if (!isLine(raw.audience)) return 'request.audience must be one plain line';
  if (!isLine(raw.undo)) return 'request.undo must be one plain line';
  if (!isTime(raw.expires_at)) return 'request.expires_at must be a UTC time';
  if (raw.amount !== null) {
    if (!isObj(raw.amount)) return 'request.amount must be an object or null';
    const amtWrong = onlyKeys(raw.amount, ['amount_minor', 'currency']);
    if (amtWrong) return `request.amount: ${amtWrong}`;
    if (!Number.isInteger(raw.amount.amount_minor) || (raw.amount.amount_minor as number) < 0) {
      return 'request.amount.amount_minor must be a non-negative integer';
    }
    if (typeof raw.amount.currency !== 'string' || !CURRENCY_PATTERN.test(raw.amount.currency)) {
      return 'request.amount.currency must be three capital letters';
    }
  }
  if ('plan_answers' in raw) {
    if (raw.kind !== 'plan_build') return 'only a plan_build approval carries plan_answers';
    if (!parsePlanAnswers(raw.plan_answers)) return 'request.plan_answers is not one of the two follow-up answers';
  }
  return null;
}

/** Check one approval against the frozen `approval` shape. Strict, like the contract. */
export function validateAppApproval(raw: unknown): { ok: true; value: AppApproval } | { ok: false; detail: string } {
  if (!isObj(raw)) return { ok: false, detail: 'approval must be an object' };
  for (const key of APPROVAL_KEYS) if (!(key in raw)) return { ok: false, detail: `${key} is required` };
  const wrong = onlyKeys(raw, APPROVAL_KEYS);
  if (wrong) return { ok: false, detail: `approval: ${wrong}` };
  if (!isId(raw.approval_id)) return { ok: false, detail: 'approval_id must be an opaque id' };
  if (!isId(raw.company_id)) return { ok: false, detail: 'company_id must be an opaque id' };
  if (!isId(raw.location_id)) return { ok: false, detail: 'location_id must be an opaque id' };
  if (!isId(raw.run_id)) return { ok: false, detail: 'run_id must be an opaque id' };
  const requestProblem = validateRequest(raw.request);
  if (requestProblem) return { ok: false, detail: requestProblem };
  if (!isOneOf(APPROVAL_STATUSES, raw.status)) {
    return { ok: false, detail: `status must be one of ${APPROVAL_STATUSES.join(', ')}` };
  }
  if (raw.decided_by !== null) {
    if (!isObj(raw.decided_by)) return { ok: false, detail: 'decided_by must be an object or null' };
    const byWrong = onlyKeys(raw.decided_by, ['kind', 'id']);
    if (byWrong) return { ok: false, detail: `decided_by: ${byWrong}` };
    if (raw.decided_by.kind !== 'owner') return { ok: false, detail: 'decided_by.kind must be owner' };
    if (!isId(raw.decided_by.id)) return { ok: false, detail: 'decided_by.id must be an opaque id' };
  }
  if (raw.decided_at !== null && !isTime(raw.decided_at)) return { ok: false, detail: 'decided_at must be a UTC time or null' };
  if (raw.decided_in !== null && !isOneOf(DECIDED_IN, raw.decided_in)) {
    return { ok: false, detail: `decided_in must be one of ${DECIDED_IN.join(', ')} or null` };
  }
  const decided = raw.status === 'approved' || raw.status === 'changes_requested';
  if (decided && (!raw.decided_by || !raw.decided_at || !raw.decided_in)) {
    return { ok: false, detail: 'a decided approval names the owner, the time and the place' };
  }
  if (raw.status === 'pending' && (raw.decided_by || raw.decided_at || raw.decided_in)) {
    return { ok: false, detail: 'a pending approval carries no decision' };
  }
  const kind = (raw.request as Dict).kind as string;
  if (raw.publish_detail !== null) {
    const detailProblem = validatePublishDetail(raw.publish_detail);
    if (detailProblem) return { ok: false, detail: detailProblem };
  }
  if (kind === 'publish' && raw.publish_detail === null) {
    return { ok: false, detail: 'a publish approval shows exactly what goes live and where' };
  }
  if (kind !== 'publish' && raw.publish_detail !== null) {
    return { ok: false, detail: 'only a publish approval carries publish_detail' };
  }
  return { ok: true, value: raw as unknown as AppApproval };
}

// ---------------------------------------------------------------------------
// Mirroring one app approval into the inbox and the waiting list
// ---------------------------------------------------------------------------

/** The tenant id for a mirrored row: explicit on a shared box, else the one box tenant. */
function mirrorTenantId(explicit?: string): string | null {
  const clean = typeof explicit === 'string' ? explicit.trim() : '';
  if (clean) return clean;
  let tenants: string[];
  try {
    tenants = Array.from(new Set(tenantRegistryIdentities().map((identity) => identity.tenantId)));
  } catch {
    tenants = [];
  }
  if (tenants.length === 1) return tenants[0];
  if (tenants.length === 0) return 'self';
  return null;
}

/** Everything the owner reads before the yes: the same lines the app shows (its approvalDisplay), whole, never cut. */
export function appApprovalSummary(approval: AppApproval): string {
  const request = approval.request;
  const obj = request.object;
  const lines = [
    `Plan: ${request.plan}`,
    `Audience: ${request.audience}`,
    `Action: ${request.action}`,
    `Object: ${obj.kind} ${obj.id}${obj.revision !== undefined ? `, revision ${obj.revision}` : ''}`,
  ];
  if (request.amount) lines.push(`Amount: ${request.amount.amount_minor} ${request.amount.currency} (minor units)`);
  if (request.plan_answers) {
    const times = request.plan_answers.reentry === 'ONCE' ? 'once only' : 'more than once';
    lines.push(`Follow-up: only drafted, not switched on; one person can go through it ${times}.`);
  }
  lines.push(`Expires: ${request.expires_at}`, `Undo: ${request.undo}`);
  if (approval.publish_detail) {
    for (const page of approval.publish_detail.pages) {
      lines.push(`Goes live: ${page.page_name} (${page.page_id}) at ${page.address ?? 'a live address that is not known yet'}. Split: ${page.split ?? 'none'}.`);
      for (const version of page.versions) {
        const look = version.look_lines.length ? `${version.look} - ${version.look_lines.join(' ')}` : version.look;
        lines.push(
          `Version ${version.version} (${version.version_name}): Look: ${look.endsWith('.') ? look : `${look}.`}`,
          `Pictures: phone ${version.narrow_picture_ref ?? 'none'}, desktop ${version.wide_picture_ref ?? 'none'}.`,
          ...version.measured_checks.map((check) =>
            `Check ${check.check_name}: ${check.passed ? 'Passed' : 'Failed'}${check.detail ? ` (${check.detail})` : ''}.`),
        );
      }
    }
  }
  return lines.join('\n');
}

/** The hash the inbox row binds the approval to, over every field of the yes. */
function approvalPlanSha256(approval: AppApproval): string {
  return createHash('sha256')
    .update(canonicalJson({
      company_id: approval.company_id,
      location_id: approval.location_id,
      run_id: approval.run_id,
      request: approval.request,
    }))
    .digest('hex');
}

function mirroredPreview(approval: AppApproval, appAddress: string): string {
  return JSON.stringify({
    text: appApprovalSummary(approval),
    links: [{ label: MIRROR_LINK_LABEL, url: appAddress }],
  });
}

function mirrorStatusWord(approvalStatus: AppApproval['status']): string {
  if (approvalStatus === 'approved') return 'approved';
  if (approvalStatus === DECLINED_ROW_STATUS) return 'declined';
  if (approvalStatus === 'pending') return 'pending';
  return 'expired';
}

/**
 * Mirror one app approval. Writes one `funnel_approvals` row and one
 * `approval_requests` row (which is both the inbox row and the waiting-on-you
 * row). The same approval id twice is a replay; a late pending copy never moves
 * a decided row back, and a different decision for a decided row is a conflict.
 */
export function mirrorAppApproval(approvalRaw: unknown, options: MirrorOptions = {}): MirrorResult {
  const checked = validateAppApproval(approvalRaw);
  if (!checked.ok) return refuse(400, 'invalid_approval', checked.detail);
  const approval = checked.value;

  const pairing = loadFunnelStudioPairing();
  if (!pairing) return refuse(409, 'not_connected', APP_NOT_CONNECTED_NOTE);
  if (approval.company_id !== pairing.company_id) {
    return refuse(403, 'company_mismatch', 'This approval belongs to another company than the paired box.');
  }
  const tenantId = mirrorTenantId(options?.tenantId);
  if (!tenantId) return refuse(400, 'tenant_required', 'A shared box must name the tenant of the mirrored approval.');
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const decided = approval.status === 'approved' || approval.status === DECLINED_ROW_STATUS;
  let rowStatus: 'pending' | 'approved' | 'changes_requested' = 'pending';
  let expiresAt = approval.request.expires_at;
  let decidedAt: string | null = null;
  let decidedBy: string | null = null;
  if (decided) {
    rowStatus = approval.status as 'approved' | 'changes_requested';
    decidedAt = approval.decided_at;
    decidedBy = approval.decided_by ? approval.decided_by.id : null;
  } else if (approval.status === 'revoked' || approval.status === 'superseded' || approval.status === 'expired') {
    // approval_requests has no revoked/superseded status; a past expiry shows it closed.
    expiresAt = CLOSED_EXPIRY;
  }

  const existing = queryOne<ApprovalRequestRow>('SELECT * FROM approval_requests WHERE request_id = ?', [approval.approval_id]);
  if (existing) {
    if (existing.tenant_id !== tenantId || existing.requested_by !== MIRROR_REQUESTED_BY) {
      return refuse(409, 'request_id_conflict', 'This request id already belongs to a Command Center approval.');
    }
    if (existing.status !== 'pending' && rowStatus === 'pending') {
      return {
        status: 200,
        payload: {
          request_id: approval.approval_id,
          approval_id: approval.approval_id,
          status: existing.status === 'changes_requested' ? 'declined' : existing.status,
          replayed: true,
        },
      };
    }
    if (existing.status !== 'pending' && rowStatus !== 'pending' && existing.status !== rowStatus) {
      return refuse(409, 'decision_conflict', 'This approval already has a different decision.');
    }
  }

  const summary = appApprovalSummary(approval);
  const previewJson = mirroredPreview(approval, pairing.app_address);
  const planSha = approvalPlanSha256(approval);
  const title = Array.from(approval.request.plan).slice(0, 200).join('');
  const capMinor = approval.request.amount ? approval.request.amount.amount_minor : null;
  const currency = approval.request.amount ? approval.request.amount.currency : null;
  const planAnswers = approval.request.plan_answers ? JSON.stringify(parsePlanAnswers(approval.request.plan_answers)) : null;

  return transaction(() => {
    const projected = recordFunnelApproval(
      { companyId: approval.company_id, locationId: approval.location_id },
      approval as unknown as Dict,
    );
    if (!projected.ok) {
      return refuse(projected.error === 'conflict' ? 409 : 400, projected.error, projected.detail);
    }

    const current = queryOne<ApprovalRequestRow>('SELECT * FROM approval_requests WHERE request_id = ?', [approval.approval_id]);
    if (current) {
      const note = rowStatus === 'pending' ? current.decision_note : null;
      const same =
        current.kind === approval.request.kind &&
        current.location_id === approval.location_id &&
        current.action === approval.request.action &&
        current.object_key === approval.request.object.id &&
        current.plan_sha256 === planSha &&
        current.cap_minor === capMinor &&
        current.currency === currency &&
        current.plan_answers === planAnswers &&
        current.title === title &&
        current.summary === summary &&
        current.preview_json === previewJson &&
        current.status === rowStatus &&
        current.expires_at === expiresAt &&
        current.decided_at === decidedAt &&
        current.decided_by === decidedBy &&
        current.decision_note === note;
      if (!same) {
        run(
          `UPDATE approval_requests
              SET kind = ?, location_id = ?, action = ?, object_key = ?, plan_sha256 = ?, cap_minor = ?, currency = ?,
                  plan_answers = ?, title = ?, summary = ?, preview_json = ?, status = ?, expires_at = ?,
                  decided_at = ?, decided_by = ?, decision_note = ?
            WHERE request_id = ? AND tenant_id = ? AND requested_by = ?`,
          [
            approval.request.kind, approval.location_id, approval.request.action, approval.request.object.id, planSha,
            capMinor, currency, planAnswers, title, summary, previewJson, rowStatus, expiresAt,
            decidedAt, decidedBy, note, approval.approval_id, tenantId, MIRROR_REQUESTED_BY,
          ],
        );
      }
      return {
        status: 200,
        payload: {
          request_id: approval.approval_id,
          approval_id: approval.approval_id,
          status: mirrorStatusWord(approval.status),
          replayed: same,
        },
      };
    }

    run(
      `INSERT INTO approval_requests
         (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256, cap_minor, currency,
          plan_answers, title, summary, preview_json, requested_by, status, expires_at, valid_until, created_at,
          decided_at, decided_by, decision_note, approval_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`,
      [
        approval.approval_id, tenantId, approval.request.kind, approval.location_id, approval.request.action,
        approval.request.object.id, planSha, capMinor, currency, planAnswers, title, summary, previewJson, MIRROR_REQUESTED_BY,
        rowStatus, expiresAt, nowIso, decidedAt, decidedBy, null,
      ],
    );
    return {
      status: 201,
      payload: {
        request_id: approval.approval_id,
        approval_id: approval.approval_id,
        status: mirrorStatusWord(approval.status),
        replayed: false,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Deciding a mirrored approval here
// ---------------------------------------------------------------------------

function keepPendingNote(requestId: string, tenantId: string, note: string): void {
  run(
    `UPDATE approval_requests SET decision_note = ?
      WHERE request_id = ? AND tenant_id = ? AND requested_by = ? AND status = 'pending'`,
    [note.slice(0, 300), requestId, tenantId, MIRROR_REQUESTED_BY],
  );
}

function plainText(value: unknown, max = 160): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length <= max ? clean : clean.slice(0, max - 3).trimEnd() + '...';
}

function refusalText(body: Dict): string | null {
  for (const key of ['message', 'detail', 'refusal', 'error']) {
    const text = plainText(body[key]);
    if (text) return text;
  }
  return null;
}

/**
 * Read the app's confirmation. Accepts the full frozen approval shape
 * (`{ approval }` or the bare approval), or a compact answer naming the decided
 * status, which is merged onto the stored approval.
 */
function confirmationFromAnswer(
  body: Dict,
  requestId: string,
  pairing: FunnelStudioPairing,
  row: ApprovalRequestRow,
  ownerIdentity: string,
  nowMs: number,
): { ok: true; value: AppApproval } | { ok: false; detail: string } | null {
  let raw: unknown = null;
  if (isObj(body.approval)) {
    raw = body.approval;
  } else if (typeof body.approval_id === 'string' && typeof body.status === 'string') {
    raw = body;
  } else {
    const rawStatus = typeof body.status === 'string' ? body.status : '';
    const decidedStatus = rawStatus === 'approved'
      ? 'approved'
      : rawStatus === 'changes_requested' || rawStatus === 'declined' ? 'changes_requested' : null;
    if (!decidedStatus || body.ok === false) return null;
    const stored = getFunnelApproval({ companyId: pairing.company_id, locationId: row.location_id }, requestId);
    if (!stored) return null;
    const base: Dict = { ...(stored as unknown as Dict) };
    delete base.decision_note;
    raw = {
      ...base,
      status: decidedStatus,
      decided_by: isObj(body.decided_by) ? body.decided_by : { kind: 'owner', id: ownerIdForIdentity(ownerIdentity) },
      decided_at: isTime(body.decided_at) ? body.decided_at : isoSeconds(nowMs),
      decided_in: isOneOf(DECIDED_IN, body.decided_in) ? body.decided_in : 'command_center',
    };
  }
  if (isObj(raw) && raw.status === 'declined') raw = { ...raw, status: 'changes_requested' };
  const checked = validateAppApproval(raw);
  if (!checked.ok) return { ok: false, detail: checked.detail };
  if (checked.value.approval_id !== requestId) return { ok: false, detail: 'the app answered about another approval' };
  if (checked.value.company_id !== pairing.company_id) return { ok: false, detail: 'the app answered for another company' };
  return checked;
}

/**
 * Send the signed-in registered owner's decision to the app once, with a fresh
 * 60-second pass for that owner. The inbox row becomes approved or declined only
 * after the app confirms; on any failure it stays pending with a note.
 */
export async function decideMirroredApproval(
  ctx: TenantContext,
  requestId: unknown,
  decision: unknown,
  options: MirrorOptions = {},
): Promise<MirrorResult> {
  if (!ctx || typeof ctx !== 'object') return refuse(403, 'owner_required', 'Only the signed-in registered owner can decide.');
  const identity = registeredFunnelStudioOwner(ctx);
  if (!identity) return refuse(403, 'owner_required', 'Only the signed-in registered owner can decide.');
  if (!isId(requestId)) return refuse(400, 'invalid_request_id', 'request_id must be an opaque id');
  if (!isOneOf(MIRROR_DECISIONS, decision)) {
    return refuse(400, 'invalid_decision', `decision must be one of ${MIRROR_DECISIONS.join(', ')}`);
  }
  const nowMs = options?.nowMs ?? Date.now();

  const row = queryOne<ApprovalRequestRow>(
    'SELECT * FROM approval_requests WHERE request_id = ? AND tenant_id = ?',
    [requestId, ctx.tenantId],
  );
  if (!row || row.requested_by !== MIRROR_REQUESTED_BY) {
    return refuse(404, 'mirror_request_not_found', 'This approval is not an app approval of this company.');
  }
  if (row.status !== 'pending') {
    return refuse(409, 'already_decided', 'This approval was already decided and cannot be decided again.');
  }
  if (Date.parse(row.expires_at) <= nowMs) {
    return refuse(409, 'request_expired', 'This approval has run out.');
  }

  const pairing = loadFunnelStudioPairing();
  if (!pairing) {
    keepPendingNote(row.request_id, row.tenant_id, APP_NOT_CONNECTED_NOTE);
    return { status: 409, payload: { error: 'not_connected', message: APP_NOT_CONNECTED_NOTE, rowOpen: true } };
  }

  let pass: FunnelStudioPass;
  try {
    pass = createFunnelStudioPass({ identity, nowMs });
  } catch (err) {
    if (err instanceof FunnelStudioError) {
      const note = err.code === 'not_connected' ? APP_NOT_CONNECTED_NOTE : err.message;
      keepPendingNote(row.request_id, row.tenant_id, note);
      return { status: err.status, payload: { error: err.code, message: note, rowOpen: true } };
    }
    throw err;
  }

  const requestKey = mirrorDecisionRequestKey(requestId, decision);
  let url: string;
  try {
    url = new URL(mirrorDecisionEndpoint(requestId), pairing.app_address).toString();
  } catch {
    keepPendingNote(row.request_id, row.tenant_id, APP_NOT_CONNECTED_NOTE);
    return { status: 409, payload: { error: 'not_connected', message: APP_NOT_CONNECTED_NOTE, rowOpen: true } };
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ approval_id: requestId, decision, request_key: requestKey, pass }),
      redirect: 'error',
      signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
    });
  } catch {
    keepPendingNote(row.request_id, row.tenant_id, APP_UNREACHABLE_NOTE);
    return { status: 503, payload: { error: 'app_unreachable', message: APP_UNREACHABLE_NOTE, rowOpen: true } };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const dict: Dict = isObj(body) ? body : {};

  const confirmed = confirmationFromAnswer(dict, requestId, pairing, row, identity, nowMs);
  if (confirmed && confirmed.ok) {
    const value = confirmed.value;
    if (value.status === 'approved' || value.status === DECLINED_ROW_STATUS) {
      const mirrored = mirrorAppApproval(value, { tenantId: row.tenant_id, nowMs });
      if (mirrored.status === 200 || mirrored.status === 201) {
        return {
          status: 200,
          payload: {
            ok: true,
            request_id: requestId,
            approval_id: requestId,
            status: value.status === 'approved' ? 'approved' : 'declined',
            approval_status: value.status,
            decided_by: value.decided_by,
            decided_at: value.decided_at,
            decided_in: value.decided_in,
          },
        };
      }
      return { status: mirrored.status, payload: { ...mirrored.payload, rowOpen: true } };
    }
  }

  if (response.ok) {
    keepPendingNote(row.request_id, row.tenant_id, APP_UNCONFIRMED_NOTE);
    return { status: 502, payload: { error: 'app_not_confirmed', message: APP_UNCONFIRMED_NOTE, rowOpen: true } };
  }

  const detail = refusalText(dict);
  const note = detail ? `Funnel Studio refused this decision: ${detail}` : 'Funnel Studio refused this decision.';
  keepPendingNote(row.request_id, row.tenant_id, note);
  const status = response.status >= 400 && response.status < 500 ? response.status : 502;
  return { status, payload: { error: 'app_refused', message: note, rowOpen: true } };
}

/** Resolve the signed-in caller from request headers and decide a mirrored approval. */
export async function decideMirroredApprovalFromHeaders(
  headers: Headers,
  requestId: unknown,
  decision: unknown,
  options: MirrorOptions = {},
): Promise<MirrorResult> {
  let ctx: TenantContext;
  try {
    ctx = await resolveTenantContext({ headers });
  } catch (err) {
    if (err instanceof TenantAccessError) {
      return refuse(403, 'tenant_identity_required', 'Sign in as the account owner to answer this.');
    }
    throw err;
  }
  return decideMirroredApproval(ctx, requestId, decision, options);
}

// ---------------------------------------------------------------------------
// Reading helpers for ApprovalCard
// ---------------------------------------------------------------------------

/** True for an inbox row this module mirrored from the app. */
export function isMirroredApprovalRequest(
  item: Pick<ApprovalRequest, 'preview'> | null | undefined,
): boolean {
  return Boolean(item?.preview?.links?.some((link) => link.label === MIRROR_LINK_LABEL));
}

/** The owner-facing status word for a mirrored row: "Declined" for changes_requested. */
export function mirrorStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    pending: 'Waiting for you',
    approved: 'Approved',
    changes_requested: 'Declined',
    declined: 'Declined',
    expired: 'Expired',
    revoked: 'Closed',
    superseded: 'Closed',
  };
  return labels[status] ?? 'Waiting for you';
}
