/**
 * POST /api/interview/completion-recovery
 *
 * Explicit, tenant-bound OWNER-SESSION recovery for a returning owner whose
 * completed interview is an old pre-stamp workspace state (e.g. the isolated
 * HOME case). This is an owner attestation about the current legacy state, not
 * a general completion toggle:
 *
 *   • requires a verified SELF tenant and a separately signed tenant session
 *     grant (not merely a Cloudflare Access email identity);
 *   • the session is a signed OWNER session (sessionKind === 'owner') and the
 *     shared isCurrentOwnerSession check passes: exact scope, live owner
 *     preflight/current owner mapping and the ownerChatId-derived subject.
 *     An interview/legacy session with the same subject is refused (#1117).
 *   • exact same-origin origin protocol/host + signed CSRF cookie + same-origin
 *     Fetch Metadata when present + explicit confirmed:true;
 *   • body may contain only confirmed, evidenceSha256, evidenceRef — scope
 *     fields are refused and scope comes solely from the verified context;
 *   • precondition: the evaluator must see stateIdentity === 'legacy-unbound'
 *     and buildInterviewComplete === true; a fresh/incomplete owner cannot use
 *     this route;
 *   • evidenceSha256 must equal sha256(JSON.stringify(buildState)) for that
 *     legacy state (the server does not read/copy any other source document);
 *
 * It records ONE immutable owner-recovery evidence row for the CURRENT verified
 * tenant triple (tenantId, companyId, installationId), via INSERT OR IGNORE.
 * It never writes build-state or interviewComplete. Subsequent state and
 * gate-status reads use the shared evaluator and become complete from evidence.
 */
import { NextRequest, NextResponse } from 'next/server';
import { resolveInterviewTenant, refuseUnverifiedTenant } from '@/lib/interview/tenant';
import { CSRF_COOKIE_NAME, verifyCsrfToken } from '@/lib/csrf-protection';
import { tenantSessionToken, verifyTenantGrant } from '@/lib/auth/tenant-context';
import { isCurrentOwnerSession } from '@/lib/auth/owner-session-current';
import { evaluateSelfInterviewCompletion } from '@/lib/interview/completion-evaluator';
import { completionEvidence, recordOwnerRecoveryEvidence, sha256OfEvidence } from '@/lib/interview/completion-evidence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'private, no-store' };
const SHA256 = /^[a-f0-9]{64}$/;

export async function POST(request: NextRequest) {
  const tenant = await resolveInterviewTenant(request);
  const refused = refuseUnverifiedTenant(tenant);
  if (refused) return refused;
  if (tenant.kind !== 'self' || !tenant.context) {
    return NextResponse.json({ error: 'self_owner_required' }, { status: 403, headers });
  }
  const context = tenant.context;
  if (!context.subject || context.subject === 'operator:api') {
    return NextResponse.json({ error: 'owner_session_required' }, { status: 403, headers });
  }
  if (!await verifyCsrfToken(request.cookies.get(CSRF_COOKIE_NAME)?.value)) {
    return NextResponse.json({ error: 'owner_session_required' }, { status: 403, headers });
  }
  try {
    const origin = new URL(request.headers.get('origin') || '');
    if (origin.host !== request.headers.get('host') || origin.protocol !== request.nextUrl.protocol) {
      throw new Error('foreign origin');
    }
  } catch {
    return NextResponse.json({ error: 'same_origin_required' }, { status: 403, headers });
  }
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') {
    return NextResponse.json({ error: 'same_origin_required' }, { status: 403, headers });
  }
  // This route is OWNER-SESSION-only, not CF-Access-identity-only. resolveTenantContext
  // also authenticates a Cloudflare Access JWT (email) without any mc_tenant_session;
  // require the separately signed session grant and match its subject/scope/host.
  const host = context.host || request.headers.get('host') || '';
  const grant = await verifyTenantGrant(tenantSessionToken(request), host, 'session');
  if (!grant || grant.subject !== context.subject || grant.tenantId !== context.tenantId ||
      grant.companyId !== context.companyId || grant.installationId !== context.installationId || grant.host !== host) {
    return NextResponse.json({ error: 'owner_session_required' }, { status: 403, headers });
  }
  // #1117 signed session kinds: an interview or legacy session can carry the
  // same subject derivation as the owner. Only an explicit sessionKind:'owner'
  // session that passes the shared live owner preflight/mapping check may
  // record the legacy-unbound recovery attestation.
  if (!isCurrentOwnerSession({
    subject: context.subject, sessionKind: context.sessionKind,
    installationId: context.installationId, tenantId: context.tenantId,
    companyId: context.companyId, host,
  })) {
    return NextResponse.json({ error: 'owner_only' }, { status: 403, headers });
  }
  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > 1024) throw new Error('oversized');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'confirmation_required' }, { status: 400, headers });
  }
  if (body.confirmed !== true) {
    return NextResponse.json({ error: 'confirmation_required' }, { status: 400, headers });
  }
  const allowedKeys = new Set(['confirmed', 'evidenceSha256', 'evidenceRef']);
  if (Object.keys(body).some((key) => !allowedKeys.has(key))) {
    return NextResponse.json({ error: 'scope_fields_not_accepted' }, { status: 400, headers });
  }
  const evidenceSha256 = typeof body.evidenceSha256 === 'string' ? body.evidenceSha256.trim().toLowerCase() : '';
  const evidenceRef = typeof body.evidenceRef === 'string' ? body.evidenceRef.trim() : '';
  if (!SHA256.test(evidenceSha256) || !evidenceRef || evidenceRef.length > 512 || /[\u0000-\u001f]/.test(evidenceRef)) {
    return NextResponse.json({ error: 'completion_evidence_invalid' }, { status: 400, headers });
  }
  try {
    const existing = completionEvidence(context);
    if (existing) {
      return NextResponse.json({ ok: true, recorded: false, alreadyRecorded: true, evidence: existing }, { headers });
    }
    // Recovery is only for the exact legacy-unbound case: a completed old state
    // whose nested commandCenterTenantVerification predates the tenant stamps.
    // A fresh/incomplete owner cannot use this route as a blanket completion flag.
    // The submitted digest must be the canonical SHA-256 of the current legacy
    // state document in this workspace (sha256(JSON.stringify(buildState))).
    const current = evaluateSelfInterviewCompletion(context, { subject: context.subject, record: false });
    if (current.interviewComplete) {
      return NextResponse.json({ ok: true, recorded: false, alreadyComplete: true, completionSource: current.completionSource }, { headers });
    }
    if (current.stateIdentity !== 'legacy-unbound' || current.buildInterviewComplete !== true) {
      return NextResponse.json({ error: 'recovery_precondition_unmet' }, { status: 409, headers });
    }
    if (sha256OfEvidence(current.buildState) !== evidenceSha256) {
      return NextResponse.json({ error: 'evidence_digest_mismatch' }, { status: 409, headers });
    }
    const evidence = recordOwnerRecoveryEvidence(context, {
      evidenceSha256,
      evidenceRef,
      recordedBy: context.subject,
      ownerSubject: context.subject,
    });
    return NextResponse.json({ ok: true, recorded: true, evidence }, { headers });
  } catch {
    return NextResponse.json({ error: 'completion_evidence_unavailable', retryable: true }, { status: 503, headers });
  }
}
