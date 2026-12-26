// Pre-activation staging helpers — NON-GATE helper for task-177.
// A stage record is not an ats_run, lease, approval or activation gate reference.
// It binds the owner's verified session to an immutable rev-3 job/fragment before
// AD_TO_TEXT_ENABLED=1 is allowed. Later a normal owner submit consumes it once.
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Profile } from './store';
import { digest, Issue, requireThat, safeHttps } from './store';
import { requestHost, tenantRegistration, tenantSessionToken, verifyTenantGrant } from '@/lib/auth/tenant-context';
import { verifyAntiForgery, verifyExactOrigin, verifyFetchMetadata } from '@/lib/auth/owner-login';
import { isCurrentOwnerSession } from '@/lib/auth/owner-session-current';

export const STAGING_SCHEMA = 'ats.pre_activation_staging.v1';
export const STAGING_AUTH_SCHEMA = 'ats.pre_activation_staging.authorization.v1';
export const STAGING_SIGNING_ENV = 'AD_TO_TEXT_STAGING_SIGNING_SECRET';
export const STAGING_CANDIDATE_ENV = {
  ref: 'AD_TO_TEXT_STAGING_CANDIDATE_REF',
  sha: 'AD_TO_TEXT_STAGING_CANDIDATE_SHA256',
  expiresAt: 'AD_TO_TEXT_STAGING_CANDIDATE_EXPIRES_AT',
} as const;

export const STAGING_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ats_stage (
    campaign TEXT NOT NULL, revision INTEGER NOT NULL,
    stagingId TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('staged','consumed','abandoned')),
    reservedRunId TEXT NOT NULL UNIQUE, visitScope TEXT NOT NULL UNIQUE,
    planDigest TEXT NOT NULL, fragmentDigest TEXT NOT NULL, answersDigest TEXT NOT NULL,
    job TEXT NOT NULL, fragment TEXT NOT NULL, approvals TEXT NOT NULL, capCents INTEGER NOT NULL,
    installationId TEXT NOT NULL, permissionRevision TEXT NOT NULL, ownerRef TEXT NOT NULL,
    ownerSessionSubject TEXT NOT NULL,
    candidatePointerRef TEXT NOT NULL, candidateGrantSha256 TEXT NOT NULL, candidateExpiresAt INTEGER NOT NULL,
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    stagingAuthorizationRef TEXT NOT NULL, stagingAuthorizationSignature TEXT NOT NULL,
    consumedAt INTEGER, consumedRun TEXT,
    abandonedAt INTEGER, abandonedBy TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS ats_stage_one_staged ON ats_stage(campaign,revision) WHERE state='staged'`;


export const STAGING_PROFILE_ENV = 'AD_TO_TEXT_STAGING_PROFILE_FILE';

/** Reviewed preactivation profile path: explicit file, else the registration
 *  profile-fields.json sibling of DATABASE_PATH (never the post-activation
 *  AD_TO_TEXT_LOCATIONS gate). No path is derived from user input. */
export function stagingProfileFile(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env[STAGING_PROFILE_ENV] || '').trim();
  if (explicit) return explicit;
  const db = String(env.DATABASE_PATH || '').trim();
  if (db) return path.join(path.dirname(db), 'registration', 'profile-fields.json');
  throw new Issue('staging_profile_unavailable', 503);
}

/** Load + validate the disabled/preactivation profile from registration fields. */
export function stagingProfileFor(reg: { tenantId: string; companyId: string; installationId: string; kind: string }, env: NodeJS.ProcessEnv = process.env): Profile {
  let raw: any;
  try { raw = JSON.parse(fs.readFileSync(stagingProfileFile(env), 'utf8')); }
  catch { throw new Issue('staging_profile_unavailable', 503); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Issue('staging_profile_unavailable', 503);
  const p = { ...raw, enabled: false, guideBase: typeof raw.guideBase === 'string' ? raw.guideBase : '' } as Profile;
  requireThat(reg.kind === 'self' && p.companyId === reg.companyId && p.tenantId === reg.tenantId && p.installationId === reg.installationId, 'staging_profile_scope_mismatch', 403);
  const strings = ['companyId','workspaceId','locationId','companyName','locationName','ownerSubject','ownerChatId','tenantId','installationId','domain','commandOrigin','publicBase','permissionRevision'] as const;
  requireThat(strings.every(k => typeof (p as any)[k] === 'string' && (p as any)[k].trim() === (p as any)[k] && (p as any)[k].length > 0 && (p as any)[k].length <= 256), 'staging_profile_invalid', 503);
  requireThat(p.pilotOnly === true && p.pilotEveryMessage === true && Array.isArray(p.pilotContactIds) && p.pilotContactIds.length === 1 && Array.isArray(p.lines) && p.lines.length === 1, 'staging_profile_invalid', 503);
  requireThat(Array.isArray(p.lines) && p.lines.length === 1 && /^\+[1-9]\d{7,14}$/.test(p.lines[0]) && /^managed-[a-f0-9]{64}$/.test(String(p.permissionRevision)), 'staging_profile_invalid', 503);
  requireThat(Array.isArray(p.pilotContactIds) && p.pilotContactIds.length === 1 && /^[a-zA-Z0-9_-]{1,100}$/.test(p.pilotContactIds[0]), 'staging_profile_invalid', 503);
  const commandOrigin = p.commandOrigin!; const publicBase = p.publicBase!; const domain = p.domain!;
  requireThat(safeHttps(commandOrigin) && new URL(commandOrigin).origin === commandOrigin && safeHttps(publicBase) && new URL(publicBase).origin + '/api/ad-to-text' === publicBase && new URL(publicBase).hostname !== new URL(commandOrigin).hostname && safeHttps('https://' + domain) && new URL('https://' + domain).hostname === domain, 'staging_profile_invalid', 503);
  requireThat(Array.isArray(p.calendars) && p.pilotOnly === true && p.pilotContactIds.length === 1 && p.lines.length === 1, 'staging_profile_invalid', 503);
  return p;
}

export interface StagingCandidateWindow {
  candidatePointerRef: string;
  candidateGrantSha256: string;
  candidateExpiresAt: number; // Unix seconds, from candidate grant expiresAt
}

/** Candidate window is operator-supplied deployment context (candidate-6 at 11:00). */
export function stagingCandidateWindow(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): StagingCandidateWindow {
  const candidatePointerRef = String(env[STAGING_CANDIDATE_ENV.ref] || '').trim();
  const candidateGrantSha256 = String(env[STAGING_CANDIDATE_ENV.sha] || '').trim().toLowerCase();
  const candidateExpiresAt = Number(env[STAGING_CANDIDATE_ENV.expiresAt] || NaN);
  if (!/^review-\d{8}T\d{4}$/.test(candidatePointerRef) || !/^[0-9a-f]{64}$/.test(candidateGrantSha256) || !Number.isSafeInteger(candidateExpiresAt)) {
    throw new Issue('staging_candidate_window_missing', 503);
  }
  if (candidateExpiresAt * 1000 <= now) throw new Issue('staging_candidate_window_expired', 409);
  return { candidatePointerRef, candidateGrantSha256, candidateExpiresAt };
}

/** Dedicated server-side signing secret. Deliberately NOT guard/source/release/session keys. */
export function stagingSigningSecret(env: NodeJS.ProcessEnv = process.env): string {
  const s = String(env[STAGING_SIGNING_ENV] || '').trim();
  if (s.length < 32) throw new Issue('staging_signing_unavailable', 503);
  return s;
}

export interface StagingAuthorizationFields {
  stagingId: string; campaignId: string; revision: number; installationId: string; permissionRevision: string;
  ownerRef: string; ownerSessionSubject: string; answersDigest: string;
  reservedRunId: string; visitScope: string; planDigest: string; fragmentDigest: string;
  candidatePointerRef: string; candidateGrantSha256: string; candidateExpiresAt: number;
  createdAt: number; expiresAt: number;
}

export function stagingAuthorizationDigest(f: StagingAuthorizationFields): string {
  return digest(JSON.stringify(stagingAuthorizationValues(f)));
}

export function stagingAuthorizationRefFor(f: StagingAuthorizationFields): string {
  return `${STAGING_AUTH_SCHEMA} sha256:${stagingAuthorizationDigest(f)}`;
}

export function signStagingAuthorization(f: StagingAuthorizationFields, env: NodeJS.ProcessEnv = process.env): { ref: string; signature: string } {
  const d = stagingAuthorizationDigest(f);
  const mac = createHmac('sha256', stagingSigningSecret(env)).update(`${STAGING_AUTH_SCHEMA}\n${d}`).digest('hex');
  return { ref: `${STAGING_AUTH_SCHEMA} sha256:${d}`, signature: `hmac-sha256:${mac}` };
}

export function verifyStagingAuthorization(f: StagingAuthorizationFields, ref: string, signature: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const want = signStagingAuthorization(f, env);
    const a = Buffer.from(ref, 'utf8'), b = Buffer.from(want.ref, 'utf8');
    const c = Buffer.from(signature, 'utf8'), d = Buffer.from(want.signature, 'utf8');
    return a.length === b.length && c.length === d.length && timingSafeEqual(a, b) && timingSafeEqual(c, d);
  } catch { return false; }
}

export interface StagingRequest {
  headers: Headers;
  cookies: { get(name: string): { value: string } | undefined };
}

/** Strict owner-session auth. Refuses an Access-only identity and any bearer. */
export async function requireStagingOwner(request: StagingRequest, p: Profile): Promise<{ subject: string; expiresAt: number }> {
  if (request.headers.get('authorization')) throw new Issue('owner_bearer_not_accepted', 403);
  let host: string;
  let reg: ReturnType<typeof tenantRegistration>;
  try { host = requestHost(request); reg = tenantRegistration(host); } catch { throw new Issue('owner_session_missing', 403); }
  if (reg.kind !== 'self' || reg.companyId !== p.companyId || reg.installationId !== p.installationId) throw new Issue('owner_session_missing', 403);
  const grant = await verifyTenantGrant(tenantSessionToken(request), host, 'session');
  if (!grant) throw new Issue('owner_session_missing', 403);
  if (!p.ownerChatId || grant.sessionKind !== 'owner' ||
      !isCurrentOwnerSession({ subject: grant.subject, sessionKind: grant.sessionKind, installationId: grant.installationId, tenantId: grant.tenantId, companyId: grant.companyId || '', host }, p.ownerChatId) ||
      grant.tenantId !== p.tenantId || grant.companyId !== p.companyId || grant.installationId !== p.installationId || grant.host !== host) {
    throw new Issue('owner_session_missing', 403);
  }
  const origin = verifyExactOrigin(request);
  if (origin === 'unconfigured') throw new Issue('owner_origin_unconfigured', 503);
  if (origin !== 'ok') throw new Issue('owner_origin_mismatch', 403);
  if (!verifyFetchMetadata(request)) throw new Issue('owner_origin_mismatch', 403);
  if (!(await verifyAntiForgery(request))) throw new Issue('owner_antiforgery_missing', 403);
  return { subject: grant.subject, expiresAt: grant.exp };
}

export function stagingAuthFields(row: any): StagingAuthorizationFields {
  return {stagingId:row.stagingId,campaignId:row.campaign,revision:row.revision,installationId:row.installationId,permissionRevision:row.permissionRevision,ownerRef:row.ownerRef,ownerSessionSubject:row.ownerSessionSubject,answersDigest:row.answersDigest,reservedRunId:row.reservedRunId,visitScope:row.visitScope,planDigest:row.planDigest,fragmentDigest:row.fragmentDigest,candidatePointerRef:row.candidatePointerRef,candidateGrantSha256:row.candidateGrantSha256,candidateExpiresAt:row.candidateExpiresAt,createdAt:row.createdAt,expiresAt:row.expiresAt};
}

export function stagingAnswersDigest(a: Record<string, string>): string {
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ?
    Object.fromEntries(Object.keys(v as object).sort().map(k => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return digest(JSON.stringify(sort(a)));
}

// Canonical JSON string of the exact list that was signed (helpers/tests use this).
export function stagingAuthorizationValues(f: StagingAuthorizationFields): (string | number)[] {
  return [STAGING_AUTH_SCHEMA, f.stagingId, f.campaignId, f.revision, f.installationId, f.permissionRevision,
    f.ownerRef, f.ownerSessionSubject, f.answersDigest, f.reservedRunId, f.visitScope, f.planDigest,
    f.fragmentDigest, f.candidatePointerRef, f.candidateGrantSha256, f.candidateExpiresAt, f.createdAt, f.expiresAt];
}