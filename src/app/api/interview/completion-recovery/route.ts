/**
 * POST /api/interview/completion-recovery
 *
 * Explicit, tenant-bound owner recovery for a returning owner whose completed
 * interview lives in an old/moved workspace (e.g. the isolated HOME case).
 * The caller proves: a signed-in SELF-tenant owner session (including the
 * invited-owner subject issued by owner-login), exact same-origin, the signed
 * CSRF cookie, and an explicit confirmed:true. It submits only the SHA-256 of
 * an accepted legacy evidence document and a non-secret reference label; the
 * server never copies or reads the source and never writes build-state or
 * interviewComplete. It records ONE immutable owner-recovery evidence row for
 * the CURRENT verified tenant triple (tenantId, companyId, installationId).
 *
 * Scope fields in the body are forbidden: the scope comes only from the
 * verified tenant context. Subsequent /api/interview/state and gate-status
 * reads use the shared completion evaluator and become complete from evidence.
 */
import { NextRequest, NextResponse } from 'next/server';
import { resolveInterviewTenant, refuseUnverifiedTenant } from '@/lib/interview/tenant';
import { CSRF_COOKIE_NAME, verifyCsrfToken } from '@/lib/csrf-protection';
import { completionEvidence, recordOwnerRecoveryEvidence } from '@/lib/interview/completion-evidence';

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
    if (origin.host !== request.headers.get('host') || !['https:', 'http:'].includes(origin.protocol)) {
      throw new Error('foreign origin');
    }
  } catch {
    return NextResponse.json({ error: 'same_origin_required' }, { status: 403, headers });
  }
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') {
    return NextResponse.json({ error: 'same_origin_required' }, { status: 403, headers });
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
