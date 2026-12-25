/**
 * operator-only owner-mapping check / provision / repair (2026-12-25 incident).
 *
 *   node --import tsx scripts/owner-mapping.ts check
 *   node --import tsx scripts/owner-mapping.ts provision --owner-email trevor@blackceo.com
 *   node --import tsx scripts/owner-mapping.ts repair --owner-email trevor@blackceo.com
 *
 * Read-only unless a provision/repair write is explicitly requested. Never mints
 * a ticket, never starts or restarts a service, never enables a feature.
 * The owner email argument is the explicit owner approval: it must be an owner
 * identity the trusted self registration already allows.
 */
import { configuredPublicOrigin, tenantRegistration } from '../src/lib/auth/tenant-context';
import {
  buildOwnerMapping,
  ensureOwnerMappingMarker,
  ownerLoginPreflight,
  ownerMappingMarkerPath,
  ownerMappingPath,
  ownerMappingPreflight,
  validateOwnerMapping,
  writeOwnerMapping,
} from '../src/lib/auth/owner-mapping';
import { resolveExplicitOwnerChatId, isKnownOperatorChatId } from '../src/lib/notify';
import fs from 'node:fs';

function argValue(argv: string[], name: string): string {
  const i = argv.indexOf(name);
  if (i === -1 || !argv[i + 1] || argv[i + 1].startsWith('--')) return '';
  return argv[i + 1].trim();
}

function hostFromConfig(): string {
  const origin = configuredPublicOrigin();
  if (!origin) throw new Error('No configured public origin (CC_PUBLIC_URL / MC_TENANT_PUBLIC_URL).');
  return origin.hostname.toLowerCase();
}

function check(): number {
  const host = hostFromConfig();
  const explicit = resolveExplicitOwnerChatId();
  const operatorOwned = !!explicit && isKnownOperatorChatId(explicit);
  const pre = ownerLoginPreflight(host);
  if (!pre.ok) {
    console.error('BLOCKED: ' + pre.message);
    console.error('code: ' + pre.code);
    console.error('owner-mapping file: ' + ownerMappingPath());
    return 2;
  }
  if (pre.source === 'owner-mapping') {
    const m = ownerMappingPreflight(host);
    if (!m.ok) { console.error('BLOCKED: ' + m.message); return 2; }
    if (!fs.existsSync(ownerMappingMarkerPath())) {
      console.error('BLOCKED: owner mapping is valid but the legacy operator-owner marker is missing.');
      console.error('Run: node --import tsx scripts/owner-mapping.ts repair --owner-email <approved owner email>');
      return 2;
    }
    console.log('OK: scoped owner mapping is valid for ' + host + ' (self-owned, installation ' + m.mapping.installationId + ').');
    return 0;
  }
  console.log(operatorOwned
    ? 'BLOCKED: operator-owned box without a scoped owner mapping.'
    : 'OK: normal client owner record resolves; no operator owner mapping is required on this box.');
  return operatorOwned ? 2 : 0;
}

function provision(repairOnly: boolean): number {
  const host = hostFromConfig();
  const ownerEmail = argValue(process.argv.slice(2), '--owner-email');
  if (!ownerEmail) {
    console.error('An explicit --owner-email is required: it is the owner approval for this self-owned installation.');
    return 2;
  }
  const registration = tenantRegistration(host);
  if (registration.kind !== 'self') { console.error('BLOCKED: owner mapping is only for a self-kind registration.'); return 2; }
  const explicit = resolveExplicitOwnerChatId();
  if (!explicit || !isKnownOperatorChatId(explicit)) {
    console.error('BLOCKED: this box does not have an explicit operator-owned owner record; no owner mapping is needed.');
    return 2;
  }
  let mapping;
  try { mapping = buildOwnerMapping({ host, ownerEmail }); } catch (err) {
    console.error('BLOCKED: ' + (err instanceof Error ? err.message : 'owner mapping could not be built'));
    return 2;
  }
  const valid = validateOwnerMapping(mapping, host);
  if (!valid.ok) { console.error('BLOCKED: ' + valid.message); return 2; }
  // Compare the RECORD on disk, not only a validated preflight: a changed
  // OPENCLAW_OWNER_CHAT_ID makes the old record fail validation, which must not
  // become a loophole to silently overwrite another owner's mapping.
  let onDisk: Record<string, unknown> | null = null;
  try { onDisk = JSON.parse(fs.readFileSync(ownerMappingPath(), 'utf8')); } catch { onDisk = null; }
  if (onDisk && typeof onDisk === 'object' && typeof onDisk.ownerChatId === 'string' && onDisk.ownerChatId !== mapping.ownerChatId) {
    console.error('BLOCKED: an existing owner mapping names a different owner; refusing to overwrite it.');
    return 2;
  }
  const where = writeOwnerMapping(mapping);
  ensureOwnerMappingMarker(mapping);
  console.log((repairOnly ? 'REPAIRED' : 'PROVISIONED') + ': scoped owner mapping written to ' + where);
  console.log('The owner mapping is validated against the trusted self registration; no ticket was minted and no service was started.');
  return 0;
}

function main(): number {
  const cmd = process.argv[2] || 'check';
  if (cmd === 'check') return check();
  if (cmd === 'provision') return provision(false);
  if (cmd === 'repair') return provision(true);
  console.error('usage: owner-mapping.ts check | provision --owner-email <email> | repair --owner-email <email>');
  return 1;
}

try { process.exitCode = main(); } catch (err) {
  console.error('owner-mapping: ' + (err instanceof Error ? err.message : 'failed'));
  process.exitCode = 1;
}
