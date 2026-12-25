/**
 * approval-requests.ts — the owner's approvals inbox.
 *
 * WHY. The Convert and Flow safety gate (Skill 44) refuses every CRM write
 * unless `CAF_APPROVAL_ID` names a launch approval record that Command Center
 * minted from the owner's own verified identity. Until this module existed,
 * nothing in the product let the owner create that record: the agent had no
 * way to say "this needs your yes", and the owner had no button to give it.
 *
 * THE SPLIT (fail-closed, both directions):
 *   - The AGENT (MC_API_TOKEN bearer, subject `operator:api`) may REGISTER a
 *     request and READ its status. It can never decide one.
 *   - Only a REGISTERED OWNER identity (signed session cookie or verified
 *     Access JWT whose subject/email is in the tenant registration) may decide.
 *     Approving mints one `launch_approvals` row with
 *     `verification_class = 'authenticated_platform_record'` and
 *     `approver` = that verified identity. The id of that row is what the agent
 *     then exports as CAF_APPROVAL_ID.
 *
 * Pure of fs/network; the DB is reached through the shared `@/lib/db` layer.
 */
import { createHash, randomUUID } from 'node:crypto';
import { configuredPublicOrigin } from '@/lib/auth/tenant-context';
import { queryAll, queryOne, run, transaction } from '@/lib/db';
import type { TenantContext } from '@/lib/auth/tenant-context';
import {
  PLAN_HASH_RE,
  OWNER_REQUEST_REF_PREFIX,
  parsePlanAnswers,
  parseStoredPlanAnswers,
  registeredClientIdentity,
  type PlanAnswers,
} from '@/lib/launch-approvals';

/**
 * Kinds the owner can approve: every kind the onboarding helper can ask about
 * (shared-utils/owner_approval/owner_approval.py KINDS). Each travels the same
 * request / deliver / decide / wait path; none implies another (F2, Skill 75
 * cause 2 — the helper's six other kinds were refused 400 at this door).
 */
export const REQUEST_KINDS = [
  'plan_build', 'paid_asset_budget', 'publish', 'automation_write', 'design_board',
  'pin_rotation', 'stub_render', 'email_deploy', 'qc_session',
  'traffic_routing', 'paid_launch', 'report_delivery', 'copy',
] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

/** `requested_by` of the rows mirrored from Funnel Studio, which alone holds their decision. */
export const MIRROR_REQUESTED_BY = 'funnel-studio';

export type RequestStatus = 'pending' | 'approved' | 'changes_requested' | 'expired';

const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_TTL_MS = 30 * 24 * 3600 * 1000;
/** E11: a pending approval older than this gets one reminder, once a day. */
export const APPROVAL_REMINDER_AFTER_MS = 24 * 3600 * 1000;
/** E11: three reminders at most, then the expiry notice is the last word. */
export const MAX_APPROVAL_REMINDERS = 3;
const ALLOWED_FIELDS = new Set([
  'kind', 'location_id', 'action', 'object_key', 'plan_sha256', 'title', 'summary',
  'preview', 'requested_by', 'expires_at', 'valid_until', 'cap_minor', 'currency',
  // F53FU1: the two PLAN MODE answers, accepted only for kind plan_build.
  'plan_answers',
  // K1: the onboarding selftest walks every kind through this same door in dry
  // mode. `dry_run: true` runs every check below and returns the verdict WITHOUT
  // inserting a row, minting anything or messaging anybody.
  'dry_run',
]);
/** Fields only the server sets; naming one is a direct-write attempt. */
const SERVER_OWNED = [
  'request_id', 'tenant_id', 'status', 'created_at', 'decided_at', 'decided_by',
  'decision_note', 'approval_id', 'approver', 'verification_class',
] as const;

export interface PreviewLink { label: string; url: string }
export interface ApprovalPreview {
  /** Plain text. Rendered as text, never as HTML. */
  text?: string;
  /** Documents the owner should open: a Google Sheet, a PDF, a draft page. */
  links?: PreviewLink[];
  /** Image URLs shown inline (https only). */
  images?: string[];
}

export interface ApprovalRequest {
  request_id: string;
  kind: RequestKind;
  location_id: string;
  action: string;
  object_key: string;
  plan_sha256: string;
  /** Money cap in minor units (cents) for paid_asset_budget; null otherwise. */
  cap_minor: number | null;
  /** ISO 4217 code paired with cap_minor; null otherwise. */
  currency: string | null;
  title: string;
  summary: string;
  preview: ApprovalPreview;
  /** F53FU1: the owner's two PLAN MODE answers, present only when stored. */
  plan_answers?: PlanAnswers;
  requested_by: string;
  status: RequestStatus;
  expires_at: string;
  /** End of the window the owner is approving (e.g. the end of the week). The minted approval stays valid at least until then. */
  valid_until: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decision_note: string | null;
  /** Set once approved: the value for CAF_APPROVAL_ID. */
  approval_id: string | null;
  /** Stable deep link the agent can send to the owner. */
  path: string;
  /** Absolute deep link when the box's public URL is configured, else null. */
  approval_url: string | null;
  /** First 6 characters of request_id: the agent prints it as "Code: XXXXXX" so a chat reply can name this request. */
  short_code: string;
  /** Every place the owner's yes is accepted from. */
  approve_by: ApproveChannel[];
}

export type ApproveChannel = 'command_center' | 'telegram' | 'chat_app';
export const APPROVE_BY: ApproveChannel[] = ['command_center', 'telegram', 'chat_app'];
/** A Funnel Studio id (`apr_<hex>`) gives its hex: its first six characters are nearly the same for every one, and read as machine text. */
export const shortCodeOf = (requestId: string): string => requestId.replace(/^.*_/, '').slice(0, 6);

/** The two PLAN MODE answers in plain words, read only from the stored answers. */
export function planAnswersLines(a: PlanAnswers | null | undefined): string[] {
  if (!a) return [];
  return [
    'Follow-up: drafted only, not switched on.',
    a.reentry === 'ONCE'
      ? 'Re-entry: one person can go through it once.'
      : 'Re-entry: one person can go through it more than once.',
  ];
}

/**
 * E11: the reminder and the expiry notice, built from the request's own title,
 * summary and code — the same words the client already read, never new ones.
 * Pure: one string in, no IO, so the notices cannot drift from the request.
 */
export function composeApprovalReminder(
  r: Pick<ApprovalRequest, 'title' | 'summary' | 'short_code'> & { plan_answers?: PlanAnswers | null; requested_by?: string },
): string {
  if (r.requested_by === MIRROR_REQUESTED_BY) {
    return [
      `Still waiting on you: ${r.title.trim()}.`,
      ...planAnswersLines(r.plan_answers),
      'Open Approvals in your Command Center to read it all and answer.',
    ].join('\n\n');
  }
  const summary = r.summary.trim();
  return [
    `Still waiting on you: ${r.title.trim()}.`,
    summary ? summary : null,
    ...planAnswersLines(r.plan_answers),
    `Reply YES with code ${r.short_code} to approve, or reply with code ${r.short_code} and say what to change.`,
  ].filter((x): x is string => !!x).join('\n\n');
}

export function composeApprovalExpired(r: Pick<ApprovalRequest, 'title' | 'short_code'>): string {
  return `"${r.title.trim()}" (code ${r.short_code}) timed out after seven days, so I put it away. Nothing was sent or paid. Ask me to raise it again when you want it.`;
}

export interface Row {
  request_id: string; tenant_id: string; kind: RequestKind; location_id: string; action: string;
  object_key: string; plan_sha256: string; cap_minor: number | null; currency: string | null;
  title: string; summary: string; preview_json: string; plan_answers: string | null;
  requested_by: string; status: 'pending' | 'approved' | 'changes_requested'; expires_at: string; valid_until: string | null;
  created_at: string; decided_at: string | null; decided_by: string | null;
  decision_note: string | null; approval_id: string | null;
}

export interface RequestResult { status: number; payload: Record<string, unknown> }
const refuse = (status: number, error: string, detail?: string): RequestResult => ({
  status, payload: detail ? { error, detail } : { error },
});

/** A mirrored row is answered through funnel-approval-mirror.ts; a yes kept only here would never reach the app. */
export function refuseMirroredRow(row: Pick<Row, 'requested_by'>): RequestResult | null {
  return row.requested_by === MIRROR_REQUESTED_BY
    ? refuse(409, 'answer_on_approvals_page', 'This approval belongs to Funnel Studio. The owner answers it on the Approvals page here or in Funnel Studio.')
    : null;
}

export const approvalRequestPath = (requestId: string): string => `/approvals/${requestId}`;

function parsePreview(raw: string): ApprovalPreview {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as ApprovalPreview) : {};
  } catch { return {}; }
}

export function toRequest(r: Row, now = Date.now()): ApprovalRequest {
  const expired = r.status === 'pending' && Date.parse(r.expires_at) <= now;
  const planAnswers = parseStoredPlanAnswers(r.plan_answers);
  return {
    request_id: r.request_id, kind: r.kind, location_id: r.location_id, action: r.action,
    object_key: r.object_key, plan_sha256: r.plan_sha256, cap_minor: r.cap_minor ?? null, currency: r.currency ?? null,
    title: r.title, summary: r.summary,
    preview: parsePreview(r.preview_json),
    ...(planAnswers ? { plan_answers: planAnswers } : {}),
    requested_by: r.requested_by,
    status: expired ? 'expired' : r.status, expires_at: r.expires_at, valid_until: r.valid_until, created_at: r.created_at,
    decided_at: r.decided_at, decided_by: r.decided_by, decision_note: r.decision_note,
    approval_id: r.approval_id, path: approvalRequestPath(r.request_id),
    short_code: shortCodeOf(r.request_id), approve_by: [...APPROVE_BY],
    approval_url: (() => { const o = configuredPublicOrigin(); return o ? `${o.origin}${approvalRequestPath(r.request_id)}` : null; })(),
  };
}

const str = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= max ? t : null;
};

/** http(s) only, no credentials in the URL; `images` additionally require https. */
function safeUrl(v: unknown, httpsOnly: boolean): string | null {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try {
    const u = new URL(v.trim());
    if (u.username || u.password) return null;
    if (u.protocol === 'https:' || (!httpsOnly && u.protocol === 'http:')) return u.toString();
  } catch { /* fall through */ }
  return null;
}

/** Longest preview text; a `copy` request carries every word of the page, so it may be longer. */
const PREVIEW_TEXT_MAX = 20000;
const COPY_TEXT_MAX = 200000;

function validatePreview(raw: unknown, textMax = PREVIEW_TEXT_MAX): ApprovalPreview | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (Object.keys(p).some((k) => !['text', 'links', 'images'].includes(k))) return null;
  const out: ApprovalPreview = {};
  if (p.text !== undefined) {
    if (typeof p.text !== 'string' || p.text.length > textMax) return null;
    out.text = p.text;
  }
  if (p.links !== undefined) {
    if (!Array.isArray(p.links) || p.links.length > 25) return null;
    out.links = [];
    for (const l of p.links) {
      const o = l as Record<string, unknown> | null;
      const label = o && typeof o === 'object' ? str(o.label, 200) : null;
      const url = o && typeof o === 'object' ? safeUrl(o.url, false) : null;
      if (!label || !url) return null;
      out.links.push({ label, url });
    }
  }
  if (p.images !== undefined) {
    if (!Array.isArray(p.images) || p.images.length > 40) return null;
    out.images = [];
    for (const i of p.images) {
      const url = safeUrl(i, true);
      if (!url) return null;
      out.images.push(url);
    }
  }
  return out;
}

/** A money cap is required for paid_asset_budget and refused for every other kind. */
function parseCap(kind: RequestKind, rawCap: unknown, rawCurrency: unknown):
  { capMinor: number | null; currency: string | null } | { error: string; detail: string } {
  if (kind !== 'paid_asset_budget') {
    if (rawCap !== undefined || rawCurrency !== undefined) return { error: 'cap_not_allowed', detail: 'cap_minor and currency belong to paid_asset_budget only' };
    return { capMinor: null, currency: null };
  }
  if (!Number.isSafeInteger(rawCap) || (rawCap as number) <= 0) return { error: 'invalid_cap_minor', detail: 'a positive whole number of minor units (cents)' };
  if (typeof rawCurrency !== 'string' || !/^[A-Z]{3}$/.test(rawCurrency) || minorDigits(rawCurrency) === null) {
    return { error: 'invalid_currency', detail: 'a supported three-letter ISO code, e.g. USD' };
  }
  return { capMinor: rawCap as number, currency: rawCurrency };
}

const KNOWN_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

/** Decimal places of a currency's minor unit (USD 2, JPY 0, KWD 3); null if unknown. */
function minorDigits(currency: string): number | null {
  if (!KNOWN_CURRENCIES.has(currency)) return null;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? null;
  } catch { return null; }
}

/** The amount as the owner reads it, e.g. "$25.00"; null when the request carries no cap. */
export function capAmountText(capMinor: number | null, currency: string | null): string | null {
  if (capMinor === null || currency === null) return null;
  const digits = minorDigits(currency);
  if (digits === null) return null;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(capMinor / 10 ** digits);
}

/** "$25.00 USD" for the owner; null when the request carries no cap. */
export function formatCap(capMinor: number | null, currency: string | null): string | null {
  const amount = capAmountText(capMinor, currency);
  return amount && currency ? `${amount} ${currency}` : null;
}

/**
 * AGENT DOOR: register "this needs the owner's yes". Only the operator/agent
 * bearer (`operator:api`) may call this; an owner session is refused because
 * the owner's way to decide is the page, not authoring requests. Registering
 * the same unexpired pending/approved plan again returns the stored request,
 * unless its yes has run out or was taken back: then a new request is made.
 */
export function createApprovalRequest(ctx: TenantContext, body: unknown): RequestResult {
  if (ctx.subject !== 'operator:api') return refuse(403, 'agent_token_required', 'requests are registered by the agent');
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return refuse(400, 'invalid_body');
  const b = body as Record<string, unknown>;
  if (SERVER_OWNED.some((k) => k in b)) return refuse(403, 'server_owned_field', 'status, approver and approval fields are set by the server only');
  const unknown = Object.keys(b).find((k) => !ALLOWED_FIELDS.has(k));
  if (unknown) return refuse(400, 'unknown_field', unknown);
  if (b.dry_run !== undefined && typeof b.dry_run !== 'boolean') return refuse(400, 'invalid_dry_run', 'dry_run is true or false');
  const dryRun = b.dry_run === true;

  const kind = b.kind as RequestKind;
  if (!REQUEST_KINDS.includes(kind)) return refuse(400, 'invalid_kind', REQUEST_KINDS.join(', '));
  let planAnswers: PlanAnswers | null = null;
  if (b.plan_answers !== undefined) {
    if (kind !== 'plan_build') return refuse(400, 'invalid_plan_answers', 'plan_answers is accepted only for kind plan_build');
    planAnswers = parsePlanAnswers(b.plan_answers);
    if (!planAnswers) {
      return refuse(400, 'invalid_plan_answers',
        'plan_answers must be {"publish":"DRAFT","reentry":"ONCE"} or {"publish":"DRAFT","reentry":"ALLOW-MULTIPLE"}');
    }
  }
  const locationId = str(b.location_id, 200);
  if (!locationId) return refuse(400, 'invalid_location_id');
  const action = str(b.action, 200);
  if (!action) return refuse(400, 'invalid_action');
  const objectKey = str(b.object_key, 500);
  if (!objectKey) return refuse(400, 'invalid_object_key');
  const planSha = typeof b.plan_sha256 === 'string' ? b.plan_sha256.trim() : '';
  if (!PLAN_HASH_RE.test(planSha)) return refuse(400, 'invalid_plan_sha256', '64 hex characters, optionally prefixed sha256:');
  const title = str(b.title, 200);
  if (!title) return refuse(400, 'invalid_title');
  const summary = str(b.summary, 4000);
  if (!summary) return refuse(400, 'invalid_summary');
  const preview = validatePreview(b.preview, kind === 'copy' ? COPY_TEXT_MAX : undefined);
  if (!preview) return refuse(400, 'invalid_preview', 'text (string), links [{label,url}], images [https url]');
  // A yes to a page's words is a yes to the words the owner was shown: they must be the hashed ones.
  if (kind === 'copy' && (!preview.text?.trim()
    || createHash('sha256').update(preview.text).digest('hex') !== PLAN_HASH_RE.exec(planSha)![1].toLowerCase())) {
    return refuse(400, 'copy_words_mismatch', 'preview.text must be the whole copy, and plan_sha256 its sha256');
  }
  const requestedBy = b.requested_by === undefined ? 'agent' : str(b.requested_by, 100);
  if (!requestedBy) return refuse(400, 'invalid_requested_by');
  const cap = parseCap(kind, b.cap_minor, b.currency);
  if ('error' in cap) return refuse(400, cap.error, cap.detail);

  const now = Date.now();
  let expires = now + DEFAULT_TTL_MS;
  if (b.expires_at !== undefined) {
    const t = typeof b.expires_at === 'string' ? Date.parse(b.expires_at) : NaN;
    if (!Number.isFinite(t) || t <= now || t > now + MAX_TTL_MS) return refuse(400, 'invalid_expires_at');
    expires = t;
  }

  let validUntil: string | null = null;
  if (b.valid_until !== undefined) {
    const t = typeof b.valid_until === 'string' ? Date.parse(b.valid_until) : NaN;
    if (!Number.isFinite(t) || t <= now || t > now + MAX_TTL_MS) return refuse(400, 'invalid_valid_until');
    validUntil = new Date(t).toISOString();
  }

  if (dryRun) {
    // K1: every check above ran on the real body; nothing is written, minted or sent.
    return { status: 200, payload: { dry_run: true, accepted: true, kind, would_expire_at: new Date(expires).toISOString() } };
  }

  const storedPlanAnswers = planAnswers ? JSON.stringify(planAnswers) : null;
  const existing = queryAll<Row>(
    `SELECT * FROM approval_requests
       WHERE tenant_id = ? AND kind = ? AND location_id = ? AND action = ? AND object_key = ? AND plan_sha256 = ?
         AND cap_minor IS ? AND currency IS ? AND plan_answers IS ?
         AND status IN ('pending','approved') AND expires_at > ?
         AND NOT EXISTS (SELECT 1 FROM launch_approvals la WHERE la.approval_id = approval_requests.approval_id
                           AND la.tenant_id = approval_requests.tenant_id AND (la.revoked = 1 OR la.expires_at <= ?))
       ORDER BY created_at DESC`,
    [ctx.tenantId, kind, locationId, action, objectKey, planSha, cap.capMinor, cap.currency, storedPlanAnswers, new Date(now).toISOString(), new Date(now).toISOString()],
  )[0];
  if (existing) return { status: 200, payload: { ...toRequest(existing, now), replayed: true } };

  const requestId = randomUUID();
  run(
    `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
       cap_minor, currency, plan_answers, title, summary, preview_json, requested_by, status, expires_at, valid_until, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [requestId, ctx.tenantId, kind, locationId, action, objectKey, planSha, cap.capMinor, cap.currency, storedPlanAnswers,
      title, summary, JSON.stringify(preview), requestedBy, new Date(expires).toISOString(), validUntil, new Date(now).toISOString()],
  );
  const row = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ?', [requestId])!;
  return { status: 201, payload: { ...toRequest(row, now) } };
}

/** One request, scoped to the caller's tenant (another tenant's id reads as not found). */
export function getApprovalRequest(tenantId: string, requestId: string): RequestResult {
  const row = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ? AND tenant_id = ?', [requestId, tenantId]);
  return row ? { status: 200, payload: { ...toRequest(row) } } : refuse(404, 'request_not_found');
}

/** The request as a plain object (for server-rendered pages), or null. */
export function loadApprovalRequest(tenantId: string, requestId: string): ApprovalRequest | null {
  const row = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ? AND tenant_id = ?', [requestId, tenantId]);
  return row ? toRequest(row) : null;
}

export function listApprovalRequests(tenantId: string, filter: 'pending' | 'all' = 'all', limit = 100): ApprovalRequest[] {
  const now = Date.now();
  const rows = queryAll<Row>(
    'SELECT * FROM approval_requests WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?',
    [tenantId, Math.max(1, Math.min(500, limit))],
  ).map((r) => toRequest(r, now));
  return filter === 'pending' ? rows.filter((r) => r.status === 'pending') : rows;
}

export function countPendingApprovals(tenantId: string): number {
  const row = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM approval_requests WHERE tenant_id = ? AND status = 'pending' AND expires_at > ?`,
    [tenantId, new Date().toISOString()],
  );
  return row?.n ?? 0;
}

/** Approval lifetime: 7 days from the click, extended to cover valid_until (max 30 days). */
export function approvalExpiry(row: Row, nowMs: number): string {
  const until = row.valid_until ? Date.parse(row.valid_until) : 0;
  return new Date(Math.min(nowMs + MAX_TTL_MS, Math.max(nowMs + DEFAULT_TTL_MS, until))).toISOString();
}

export interface DecisionInput { decision: 'approve' | 'request_changes'; note?: string }

/**
 * OWNER DOOR: approve, or ask for changes. `ctx` MUST come from
 * resolveTenantContext. The agent bearer is refused 403 (it is never a
 * registered client identity). Approve mints exactly one launch_approvals row;
 * a repeated approve returns the same record (idempotent), and the
 * unique (tenant, source_message_ref) constraint backs that up at the table.
 * The minted record lives 7 days from the click (not from the request), or until
 * the request's valid_until if later (max 30 days), so a late yes is still usable.
 * Binding: scope = JSON {location_id, action, object_key}; plan_hash = sha256:<hex>.
 */
export function decideApprovalRequest(ctx: TenantContext, requestId: string, input: unknown): RequestResult {
  const identity = registeredClientIdentity(ctx);
  if (!identity) return refuse(403, 'client_identity_required', "only the tenant's registered owner may decide");
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return refuse(400, 'invalid_body');
  const { decision, note } = input as Record<string, unknown>;
  if (decision !== 'approve' && decision !== 'request_changes') return refuse(400, 'invalid_decision', 'approve | request_changes');
  if (note !== undefined && (typeof note !== 'string' || note.length > 2000)) return refuse(400, 'invalid_note');
  const cleanNote = typeof note === 'string' ? note.trim() : '';

  return transaction(() => {
    const row = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ? AND tenant_id = ?', [requestId, ctx.tenantId]);
    if (!row) return refuse(404, 'request_not_found');
    const mirrored = refuseMirroredRow(row);
    if (mirrored) return mirrored;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (row.status === 'approved' && decision === 'approve') {
      return { status: 200, payload: { ...toRequest(row, nowMs), replayed: true } };
    }
    if (row.status !== 'pending') return refuse(409, 'request_not_pending', row.status);
    if (Date.parse(row.expires_at) <= nowMs) return refuse(409, 'request_expired');

    if (decision === 'request_changes') {
      run(
        `UPDATE approval_requests SET status = 'changes_requested', decided_at = ?, decided_by = ?, decision_note = ?
          WHERE request_id = ? AND status = 'pending'`,
        [nowIso, identity, cleanNote, requestId],
      );
    } else {
      const approvalId = randomUUID();
      const digest = PLAN_HASH_RE.exec(row.plan_sha256)![1].toLowerCase();
      const scope = JSON.stringify({ location_id: row.location_id, action: row.action, object_key: row.object_key });
      run(
        `INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind, plan_hash, scope,
           cap_minor, currency, expires_at, revoked, source_message_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [approvalId, ctx.tenantId, identity, row.kind, `sha256:${digest}`, scope, row.cap_minor ?? null, row.currency ?? null,
          approvalExpiry(row, nowMs), `${OWNER_REQUEST_REF_PREFIX}${requestId}`, nowIso],
      );
      run(
        `UPDATE approval_requests SET status = 'approved', decided_at = ?, decided_by = ?, decision_note = ?, approval_id = ?
          WHERE request_id = ? AND status = 'pending'`,
        [nowIso, identity, cleanNote, approvalId, requestId],
      );
    }
    const updated = queryOne<Row>('SELECT * FROM approval_requests WHERE request_id = ?', [requestId])!;
    return { status: 200, payload: { ...toRequest(updated, nowMs) } };
  });
}
