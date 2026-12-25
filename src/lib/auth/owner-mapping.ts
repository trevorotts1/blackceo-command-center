/**
 * Scoped owner mapping for operator-owned installations (2026-12-25 incident).
 *
 * Incident: an isolated pilot HOME (.openclaw/workspace) had no legacy
 * .operator-is-owner marker, so operatorIsOwnerBox() returned false,
 * resolveOwnerChatId() rejected the explicit owner chat id because it is a
 * known OPERATOR id, and mint-owner-login refused to mint. The marker had
 * been created by hand; it named no installation, tenant, owner or approval.
 *
 * This module is the supported, scoped alternative:
 *   - one record per installation, in <workspace-parent>/.openclaw/owner-mapping.json
 *     (override CC_OWNER_MAPPING_FILE), mode 0600;
 *   - validates the trusted SELF-kind registration, exact installation / tenant
 *     / company / host, the explicit owner record, an operator id that equals
 *     the explicit owner id, and an owner approval recorded against the
 *     registration's allowed owner identities;
 *   - fail-closed: missing record or any mismatch blocks owner login;
 *   - never infers ownership from an operator id alone: an operator id is the
 *     owner only through this scoped record;
 *   - leaves a normal client box unchanged: a non-operator owner chat id
 *     continues to resolve through the pre-existing path.
 */
import fs from 'node:fs';
import path from 'node:path';
import { tenantRegistration } from './tenant-context';
import { ownerSubjectForChatId } from './owner-login';
import {
  isKnownOperatorChatId,
  resolveExplicitOwnerChatId,
  resolveOwnerChatId,
  resolveWorkspaceBase,
} from '../notify';

export const OWNER_MAPPING_SCHEMA = 'cc.owner-mapping.v1';
export const OWNER_MAPPING_FILENAME = 'owner-mapping.json';

export type OwnerMappingProblem =
  | 'owner_mapping_missing'
  | 'owner_mapping_unreadable'
  | 'owner_mapping_invalid'
  | 'owner_mapping_not_self_owned'
  | 'owner_mapping_installation_mismatch'
  | 'owner_mapping_tenant_mismatch'
  | 'owner_mapping_company_mismatch'
  | 'owner_mapping_host_mismatch'
  | 'owner_mapping_owner_mismatch'
  | 'owner_mapping_operator_mismatch'
  | 'owner_mapping_authorization_invalid'
  | 'owner_record_missing';

export interface OwnerMappingAuthorization {
  kind: 'owner-approved';
  by: string;
  at: string;
  note?: string;
}

export interface OwnerMapping {
  schema: typeof OWNER_MAPPING_SCHEMA;
  installationId: string;
  tenantId: string;
  companyId: string;
  host: string;
  ownerChatId: string;
  operatorChatId: string;
  ownerSubject: string;
  selfOwned: true;
  authorization: OwnerMappingAuthorization;
}

export type OwnerMappingPreflight =
  | { ok: true; mapping: OwnerMapping; ownerChatId: string }
  | { ok: false; code: OwnerMappingProblem; message: string };

export type OwnerLoginPreflight =
  | { ok: true; ownerChatId: string; source: 'owner-mapping' | 'client-owner-record' }
  | { ok: false; code: OwnerMappingProblem; message: string };

/** The one path provisioning, mint, serve and renew all consult. */
export function ownerMappingPath(): string {
  const override = (process.env.CC_OWNER_MAPPING_FILE || '').trim();
  if (override) return override;
  return path.join(path.dirname(resolveWorkspaceBase()), OWNER_MAPPING_FILENAME);
}

/** Human-readable, actionable text. No raw JSON, no secret, no chat id in UI copy. */
export function ownerMappingProblemMessage(code: OwnerMappingProblem): string {
  switch (code) {
    case 'owner_mapping_missing':
      return 'Owner sign-in is not configured for this installation yet. Ask your operator to run the owner-mapping check and repair.';
    case 'owner_mapping_unreadable':
      return 'Owner sign-in is configured but its owner mapping cannot be read. Ask your operator to run the owner-mapping repair.';
    case 'owner_mapping_not_self_owned':
      return 'Owner sign-in is only available on this installation\'s own (self) registration.';
    case 'owner_mapping_installation_mismatch':
    case 'owner_mapping_tenant_mismatch':
    case 'owner_mapping_company_mismatch':
    case 'owner_mapping_host_mismatch':
      return 'Owner sign-in is blocked: the owner mapping belongs to a different installation. Ask your operator to re-run the owner-mapping check.';
    case 'owner_mapping_owner_mismatch':
    case 'owner_mapping_operator_mismatch':
      return 'Owner sign-in is blocked: the configured owner does not match the ownership records for this installation. Ask your operator to run the owner-mapping check.';
    case 'owner_mapping_authorization_invalid':
      return 'Owner sign-in is blocked: the owner mapping has no valid owner approval for this installation. Ask your operator to run the owner-mapping repair.';
    case 'owner_record_missing':
      return 'No explicit owner record resolves on this box. Ask your operator to configure the owner before offering sign-in.';
    default:
      return 'Owner sign-in is temporarily unavailable. Ask your operator to run the owner-mapping check.';
  }
}

function isText(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Validate a supplied mapping record against the trusted installation state.
 * Pure: no file read. `host` is always the request/mint host, never a record field.
 */
export function validateOwnerMapping(record: unknown, host: string, nowMs: number = Date.now()): OwnerMappingPreflight {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, code: 'owner_mapping_invalid', message: ownerMappingProblemMessage('owner_mapping_invalid') };
  }
  const r = record as Record<string, unknown>;
  if (r.schema !== OWNER_MAPPING_SCHEMA) return { ok: false, code: 'owner_mapping_invalid', message: ownerMappingProblemMessage('owner_mapping_invalid') };
  if (r.selfOwned !== true) return { ok: false, code: 'owner_mapping_not_self_owned', message: ownerMappingProblemMessage('owner_mapping_not_self_owned') };
  if (!isText(r.installationId) || !isText(r.tenantId) || !isText(r.companyId) || !isText(r.host) || !isText(r.ownerChatId) || !isText(r.operatorChatId) || !isText(r.ownerSubject)) {
    return { ok: false, code: 'owner_mapping_invalid', message: ownerMappingProblemMessage('owner_mapping_invalid') };
  }
  let registration;
  try { registration = tenantRegistration(host); } catch {
    return { ok: false, code: 'owner_mapping_not_self_owned', message: ownerMappingProblemMessage('owner_mapping_not_self_owned') };
  }
  if (registration.kind !== 'self') return { ok: false, code: 'owner_mapping_not_self_owned', message: ownerMappingProblemMessage('owner_mapping_not_self_owned') };
  if (r.installationId !== registration.installationId) return { ok: false, code: 'owner_mapping_installation_mismatch', message: ownerMappingProblemMessage('owner_mapping_installation_mismatch') };
  if (r.tenantId !== registration.tenantId) return { ok: false, code: 'owner_mapping_tenant_mismatch', message: ownerMappingProblemMessage('owner_mapping_tenant_mismatch') };
  if (r.companyId !== registration.companyId) return { ok: false, code: 'owner_mapping_company_mismatch', message: ownerMappingProblemMessage('owner_mapping_company_mismatch') };
  if (r.host !== host) return { ok: false, code: 'owner_mapping_host_mismatch', message: ownerMappingProblemMessage('owner_mapping_host_mismatch') };
  // The env values are the box's own configuration; when present they must agree.
  const envInstall = (process.env.MC_INSTALLATION_ID || '').trim();
  const envTenant = (process.env.MC_TENANT_ID || '').trim();
  const envCompany = (process.env.MC_COMPANY_ID || '').trim();
  if (envInstall && r.installationId !== envInstall) return { ok: false, code: 'owner_mapping_installation_mismatch', message: ownerMappingProblemMessage('owner_mapping_installation_mismatch') };
  if (envTenant && r.tenantId !== envTenant) return { ok: false, code: 'owner_mapping_tenant_mismatch', message: ownerMappingProblemMessage('owner_mapping_tenant_mismatch') };
  if (envCompany && r.companyId !== envCompany) return { ok: false, code: 'owner_mapping_company_mismatch', message: ownerMappingProblemMessage('owner_mapping_company_mismatch') };
  // Explicit owner record must be the same id, and the operator id must equal it.
  if (r.ownerChatId !== r.operatorChatId) return { ok: false, code: 'owner_mapping_operator_mismatch', message: ownerMappingProblemMessage('owner_mapping_operator_mismatch') };
  if (!isKnownOperatorChatId(r.ownerChatId)) return { ok: false, code: 'owner_mapping_operator_mismatch', message: ownerMappingProblemMessage('owner_mapping_operator_mismatch') };
  const explicit = resolveExplicitOwnerChatId();
  if (!explicit || explicit !== r.ownerChatId) return { ok: false, code: 'owner_mapping_owner_mismatch', message: ownerMappingProblemMessage('owner_mapping_owner_mismatch') };
  if (r.ownerSubject !== ownerSubjectForChatId(r.ownerChatId)) return { ok: false, code: 'owner_mapping_owner_mismatch', message: ownerMappingProblemMessage('owner_mapping_owner_mismatch') };
  // Owner approval must name an identity that this self registration already allows.
  const a = r.authorization;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, code: 'owner_mapping_authorization_invalid', message: ownerMappingProblemMessage('owner_mapping_authorization_invalid') };
  const auth = a as Record<string, unknown>;
  if (auth.kind !== 'owner-approved' || !isText(auth.by) || !isText(auth.at)) return { ok: false, code: 'owner_mapping_authorization_invalid', message: ownerMappingProblemMessage('owner_mapping_authorization_invalid') };
  const allowed = new Set<string>([
    ...((registration.allowedEmails ?? []) as string[]),
    ...((registration.subjects ?? []) as string[]),
  ].filter((x) => typeof x === 'string').map((x) => x.toLowerCase()));
  if (!allowed.has(auth.by.toLowerCase())) return { ok: false, code: 'owner_mapping_authorization_invalid', message: ownerMappingProblemMessage('owner_mapping_authorization_invalid') };
  const at = Date.parse(auth.at);
  if (!Number.isFinite(at) || at > nowMs) return { ok: false, code: 'owner_mapping_authorization_invalid', message: ownerMappingProblemMessage('owner_mapping_authorization_invalid') };
  const mapping: OwnerMapping = {
    schema: OWNER_MAPPING_SCHEMA,
    installationId: r.installationId,
    tenantId: r.tenantId,
    companyId: r.companyId,
    host: r.host,
    ownerChatId: r.ownerChatId,
    operatorChatId: r.operatorChatId,
    ownerSubject: r.ownerSubject,
    selfOwned: true,
    authorization: { kind: 'owner-approved', by: auth.by, at: auth.at, ...(isText(auth.note) ? { note: auth.note } : {}) },
  };
  return { ok: true, mapping, ownerChatId: mapping.ownerChatId };
}

/** Read the scoped record for `host` and validate it. Fail-closed on anything else. */
export function ownerMappingPreflight(host: string, nowMs: number = Date.now()): OwnerMappingPreflight {
  let raw: string;
  try { raw = fs.readFileSync(ownerMappingPath(), 'utf8'); } catch (err: any) {
    if (err && err.code === 'ENOENT') return { ok: false, code: 'owner_mapping_missing', message: ownerMappingProblemMessage('owner_mapping_missing') };
    return { ok: false, code: 'owner_mapping_unreadable', message: ownerMappingProblemMessage('owner_mapping_unreadable') };
  }
  let doc: unknown;
  try { doc = JSON.parse(raw); } catch {
    return { ok: false, code: 'owner_mapping_unreadable', message: ownerMappingProblemMessage('owner_mapping_unreadable') };
  }
  return validateOwnerMapping(doc, host, nowMs);
}

/** What the login path consults immediately before mint / serve / renew. */
export function ownerLoginPreflight(host: string): OwnerLoginPreflight {
  const explicit = resolveExplicitOwnerChatId();
  if (explicit && isKnownOperatorChatId(explicit)) {
    const pre = ownerMappingPreflight(host);
    if (!pre.ok) return pre;
    return { ok: true, ownerChatId: pre.ownerChatId, source: 'owner-mapping' };
  }
  const owner = resolveOwnerChatId();
  if (owner) return { ok: true, ownerChatId: owner, source: 'client-owner-record' };
  return { ok: false, code: 'owner_record_missing', message: ownerMappingProblemMessage('owner_record_missing') };
}

/** Build a record from the trusted configuration. Caller must already have authorised the owner. */
export function buildOwnerMapping(input: { host: string; ownerEmail: string; at?: string }): OwnerMapping {
  const host = input.host;
  const registration = tenantRegistration(host);
  if (registration.kind !== 'self') throw new Error('owner mapping requires a self-kind registration');
  const ownerChat = resolveExplicitOwnerChatId();
  if (!ownerChat || !isKnownOperatorChatId(ownerChat)) throw new Error('owner mapping requires an explicit operator-owned owner record');
  const allowed = new Set<string>([
    ...((registration.allowedEmails ?? []) as string[]),
    ...((registration.subjects ?? []) as string[]),
  ].map((x) => String(x).toLowerCase()));
  const by = input.ownerEmail.trim();
  if (!by || !allowed.has(by.toLowerCase())) throw new Error('owner approval must name an owner identity allowed by this registration');
  return {
    schema: OWNER_MAPPING_SCHEMA,
    installationId: registration.installationId,
    tenantId: registration.tenantId,
    companyId: registration.companyId,
    host,
    ownerChatId: ownerChat,
    operatorChatId: ownerChat,
    ownerSubject: ownerSubjectForChatId(ownerChat),
    selfOwned: true,
    authorization: { kind: 'owner-approved', by, at: input.at ?? new Date().toISOString() },
  };
}

/** Write the record with the private mode used by the other operator records. */
export function writeOwnerMapping(mapping: OwnerMapping): string {
  const target = ownerMappingPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, JSON.stringify(mapping, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch { /* best effort on platforms without chmod */ }
  return target;
}

/** The legacy marker notify.ts reads for operator-owned notification routing. */
export function ownerMappingMarkerPath(): string {
  return path.join(path.dirname(resolveWorkspaceBase()), '.operator-is-owner');
}

/** Upgrade/repair: after a valid mapping exists, make the legacy marker agree. */
export function ensureOwnerMappingMarker(mapping: OwnerMapping): boolean {
  const marker = ownerMappingMarkerPath();
  const text = 'Owner mapping approved for installation ' + mapping.installationId + ' by ' + mapping.authorization.by + ' at ' + mapping.authorization.at + '\n';
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, text, { mode: 0o600 });
    return true;
  } catch { return false; }
}
