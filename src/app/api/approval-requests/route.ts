import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantContext, TenantAccessError } from '@/lib/auth/tenant-context';
import { countPendingApprovals, createApprovalRequest, getApprovalRequest, listApprovalRequests } from '@/lib/approval-requests';
import { run } from '@/lib/db';
import { SETUP_APPROVAL_ACTION } from '@/lib/ad-to-text/service-actions';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * One choice the owner can click on a decision (04 Part 4, R42/U31):
 * key, label, picture link and whether it is the recommended one.
 */
export interface ApprovalChoice {
  key: string;
  label: string;
  /** Picture link: an https address, or a path on this site such as /api/... */
  image?: string;
  recommended?: boolean;
}

/** A decision offers one to four choices (04 Part 4). */
const MAX_CHOICES = 4;

/** https link without credentials, or a site path like /api/...; never javascript:, data: or //host. */
function safePictureLink(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 2000 || /[\s\\\u0000-\u001f]/.test(s)) return null;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  try {
    const u = new URL(s);
    if (u.username || u.password) return null;
    if (u.protocol === 'https:') return s;
  } catch { /* not a URL */ }
  return null;
}

function parseChoices(raw: unknown): { choices: ApprovalChoice[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CHOICES) {
    return { error: `choices must be a list of one to ${MAX_CHOICES} choices` };
  }
  const keys = new Set<string>();
  const out: ApprovalChoice[] = [];
  let recommendedCount = 0;
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return { error: 'each choice needs a key and a label' };
    const c = item as Record<string, unknown>;
    const unknown = Object.keys(c).find((k) => !['key', 'label', 'image', 'recommended'].includes(k));
    if (unknown) return { error: `unknown field in a choice: ${unknown}` };
    const key = typeof c.key === 'string' ? c.key.trim() : '';
    const label = typeof c.label === 'string' ? c.label.trim() : '';
    if (!key || key.length > 40) return { error: 'each choice needs a short key' };
    if (!label || label.length > 300) return { error: 'each choice needs a label' };
    if (keys.has(key)) return { error: `two choices share the key ${key}` };
    keys.add(key);
    if (c.recommended !== undefined && typeof c.recommended !== 'boolean') return { error: 'recommended is true or false' };
    const choice: ApprovalChoice = { key, label };
    if (c.image !== undefined) {
      const image = safePictureLink(c.image);
      if (!image) return { error: 'a picture link must be an https address or a path on this site' };
      choice.image = image;
    }
    if (c.recommended === true) { choice.recommended = true; recommendedCount += 1; }
    out.push(choice);
  }
  if (recommendedCount > 1) return { error: 'only one choice may be recommended' };
  return { choices: out };
}

/**
 * The approvals store has no choices column yet, so the stored choices ride in
 * its existing preview JSON. Every API answer lifts them to a top-level
 * `choices` list and strips them from `preview`.
 * shortcut: choices live in preview_json, add a column + migration when the store grows one.
 */
function liftChoices(payload: Record<string, unknown>): Record<string, unknown> {
  const rawPreview = payload.preview;
  if (!rawPreview || typeof rawPreview !== 'object' || Array.isArray(rawPreview)) return payload;
  const preview: Record<string, unknown> = { ...(rawPreview as Record<string, unknown>) };
  const stored = preview.choices;
  delete preview.choices;
  const out: Record<string, unknown> = { ...payload, preview };
  if (Array.isArray(stored)) out.choices = stored;
  return out;
}

function storeChoices(tenantId: string, requestId: string, preview: Record<string, unknown>, choices: ApprovalChoice[]): void {
  const next: Record<string, unknown> = { ...preview };
  delete next.choices;
  next.choices = choices;
  run('UPDATE approval_requests SET preview_json = ? WHERE request_id = ? AND tenant_id = ?', [JSON.stringify(next), requestId, tenantId]);
}

/**
 * POST /api/approval-requests — the AGENT registers "this needs the owner's
 * yes" (MC_API_TOKEN bearer only; an owner session answers 403). The agent can
 * create and read requests; it has no door that decides one. The owner decides
 * on /approvals/<request_id>, which mints the launch approval record.
 *
 * An optional `choices` list turns the request into a decision (R42): each
 * choice has a key, a label, an optional picture link and an optional
 * recommended flag. The owner answers it with one click on /approvals.
 */
export async function POST(request: NextRequest) {
  let ctx;
  try {
    ctx = await resolveTenantContext(request);
  } catch (err) {
    if (err instanceof TenantAccessError) return NextResponse.json({ error: 'tenant_identity_required' }, { status: 403 });
    throw err;
  }
  let body: unknown;
  try { body = await request.json(); } catch { body = null; }
  // The store trims `action`, so compare it trimmed.
  if (String((body as Record<string, unknown> | null)?.action ?? '').trim() === SETUP_APPROVAL_ACTION) {
    return NextResponse.json({ error: 'signed_setup_service_required' }, { status: 403 });
  }
  if (process.env.AD_TO_TEXT_ISOLATED_HOST === '1') {
    const {profile, boundOrigin} = await import('@/lib/ad-to-text/store');
    try {
      const p = profile(ctx.companyId);
      boundOrigin(p, ctx);
      const b = body as Record<string,unknown>;
      // The exact request of Skill 87 crm/workflow_folder.py sent by owner_approval.py, which adds requested_by 'agent'.
      const keys = ['kind','action','location_id','object_key','plan_sha256','title','summary','requested_by'];
      if (!p.pilotOnly || ctx.subject !== 'operator:api' || !b) {
        return NextResponse.json({error:'pilot_scope_required'}, {status:403});
      }
      if (b.action === 'ad-to-text-page-publish') {
        const {pilotPagePublish} = await import('@/lib/ad-to-text/workflow-approval');
        const {setup} = await import('@/lib/ad-to-text/store');
        const expires_at = pilotPagePublish(setup(), p, b);
        if (!expires_at) return NextResponse.json({error:'pilot_scope_required'}, {status:403});
        body = {...b, expires_at};
      } else if (Object.keys(b).length !== keys.length ||
          !keys.every(k => typeof b[k] === 'string') || b.kind !== 'automation_write' ||
          b.action !== 'workflow-folder-create' || b.location_id !== p.locationId || b.object_key !== 'ZHC Ad to Text' ||
          b.title !== 'Create the Ad to Text workflow folder' || b.requested_by !== 'agent' ||
          b.summary !== 'Create one empty folder named ZHC Ad to Text in Automations for ' + p.locationName +
            ' in Convert and Flow Go High Level. This leaves workflows and phone settings unchanged and sends no messages.') {
        return NextResponse.json({error:'pilot_scope_required'}, {status:403});
      }
    } catch { return NextResponse.json({error:'pilot_scope_required'}, {status:403}); }
  }
  let choices: ApprovalChoice[] | undefined;
  if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'choices')) {
    const parsed = parseChoices((body as Record<string, unknown>).choices);
    if ('error' in parsed) return NextResponse.json({ error: 'invalid_choices', detail: parsed.error }, { status: 400 });
    choices = parsed.choices;
    const withoutChoices: Record<string, unknown> = { ...(body as Record<string, unknown>) };
    delete withoutChoices.choices;
    body = withoutChoices;
  }
  const result = createApprovalRequest(ctx, body);
  if (result.status === 201 && choices && typeof result.payload.request_id === 'string') {
    const created = result.payload;
    const requestId = created.request_id as string;
    const preview = created.preview && typeof created.preview === 'object' && !Array.isArray(created.preview)
      ? { ...(created.preview as Record<string, unknown>) } : {};
    storeChoices(ctx.tenantId, requestId, preview, choices);
    return NextResponse.json(liftChoices(getApprovalRequest(ctx.tenantId, requestId).payload), { status: 201 });
  }
  if (result.status === 200 && choices && typeof result.payload.request_id === 'string') {
    // A retry of the same request: keep the first stored choices, or add them
    // when the first store happened without them.
    const stored = result.payload.preview && typeof result.payload.preview === 'object' && !Array.isArray(result.payload.preview)
      ? (result.payload.preview as Record<string, unknown>) : {};
    if (!Array.isArray(stored.choices)) {
      const requestId = result.payload.request_id as string;
      storeChoices(ctx.tenantId, requestId, stored, choices);
      return NextResponse.json({ ...liftChoices(getApprovalRequest(ctx.tenantId, requestId).payload), replayed: true }, { status: 200 });
    }
  }
  return NextResponse.json(liftChoices(result.payload), { status: result.status });
}

/**
 * GET /api/approval-requests?status=pending|all — list for this tenant. Both
 * the agent bearer and the verified owner may read. `pending_count` counts
 * unexpired pending requests (the dashboard badge). A request that carries
 * choices returns them as a top-level `choices` list.
 */
export async function GET(request: NextRequest) {
  let ctx;
  try {
    ctx = await resolveTenantContext(request);
  } catch (err) {
    if (err instanceof TenantAccessError) return NextResponse.json({ error: 'tenant_identity_required' }, { status: 403 });
    throw err;
  }
  const status = request.nextUrl.searchParams.get('status') === 'pending' ? 'pending' : 'all';
  const requests = listApprovalRequests(ctx.tenantId, status).map((r) => liftChoices(r as unknown as Record<string, unknown>));
  return NextResponse.json({
    requests,
    pending_count: countPendingApprovals(ctx.tenantId),
  });
}
