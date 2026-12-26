/**
 * Owner-launch provenance assertion (review-integration interface, v1).
 *
 * Required by ownerOnlyScopeFromSession so BOTH guideBase and guide GET are hidden
 * for any session that was not launched through the signed owner launch flow.
 * Legacy/unmarked sessions simply lack owner_launch_assertion and are denied.
 */
export const OWNER_LAUNCH_ASSERTION_SCHEMA = 'ats.owner-launch-assertion.v1'
export const OWNER_LAUNCH_ASSERTION_VERSION = 1
export const OWNER_LAUNCH_MAX_SKEW_SECONDS = 300

export type OwnerLaunchAssertion = {
  schema: 'ats.owner-launch-assertion.v1'
  version: 1
  ownerActorSha256: string
  sessionKind: 'owner' | 'access-only'
  ownerSubject: string
  grantSha256: string
  installationId: string
  activeReleaseDigest: string
  installationEpoch: number
  issuedAt: string
  expiresAt: string
}

export type OwnerLaunchAssertionExpected = {
  installationId: string
  installationEpoch: number
  activeReleaseDigest: string
  ownerSubject: string
  nowMs?: number
}

const HEX64 = /^[0-9a-f]{64}$/
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const isHex = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 512
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)

function timestampMs(v: unknown, label: string): number {
  if (typeof v !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(v)) throw new Error('owner launch assertion ' + label + ' is not an ISO timestamp with zone')
  const t = Date.parse(v)
  if (!Number.isFinite(t)) throw new Error('owner launch assertion ' + label + ' is not a valid timestamp')
  return t
}

/** Strict v1 validation. Throws Error on any mismatch; returns the same validated object. */
export function validateOwnerLaunchAssertion(value: unknown, expected: OwnerLaunchAssertionExpected, nowMs?: number): OwnerLaunchAssertion {
  if (!isObj(value)) throw new Error('owner launch assertion is missing')
  const keys = ['schema', 'version', 'ownerActorSha256', 'sessionKind', 'ownerSubject', 'grantSha256',
    'installationId', 'activeReleaseDigest', 'installationEpoch', 'issuedAt', 'expiresAt']
  if (Object.keys(value).sort().join(',') !== keys.sort().join(',')) throw new Error('owner launch assertion fields are not exact')
  if (value.schema !== OWNER_LAUNCH_ASSERTION_SCHEMA) throw new Error('owner launch assertion schema is not recognized')
  if (value.version !== OWNER_LAUNCH_ASSERTION_VERSION) throw new Error('owner launch assertion version is not supported')
  if (!isHex(value.ownerActorSha256)) throw new Error('owner launch assertion ownerActorSha256 is invalid')
  if (value.sessionKind !== 'owner' && value.sessionKind !== 'access-only') throw new Error('owner launch assertion sessionKind is not allowed')
  if (!isText(value.ownerSubject)) throw new Error('owner launch assertion ownerSubject is invalid')
  if (!isHex(value.grantSha256)) throw new Error('owner launch assertion grantSha256 is invalid')
  if (!isText(value.installationId)) throw new Error('owner launch assertion installationId is invalid')
  if (!isHex(value.activeReleaseDigest)) throw new Error('owner launch assertion activeReleaseDigest is invalid')
  if (!isInt(value.installationEpoch) || value.installationEpoch < 1) throw new Error('owner launch assertion installationEpoch is invalid')

  if (value.installationId !== expected.installationId) throw new Error('owner launch assertion is for a different installation')
  if (value.installationEpoch !== expected.installationEpoch) throw new Error('owner launch assertion is for a different installation epoch')
  if (value.activeReleaseDigest !== expected.activeReleaseDigest) throw new Error('owner launch assertion is for a different active release')
  if (value.ownerSubject !== expected.ownerSubject) throw new Error('owner launch assertion is for a different owner')

  const now = nowMs ?? expected.nowMs ?? Date.now()
  const issued = timestampMs(value.issuedAt, 'issuedAt')
  const expires = timestampMs(value.expiresAt, 'expiresAt')
  if (issued > now + OWNER_LAUNCH_MAX_SKEW_SECONDS * 1000) throw new Error('owner launch assertion is not yet valid')
  if (expires <= now) throw new Error('owner launch assertion has expired')
  if (expires <= issued) throw new Error('owner launch assertion expiry is not after issue')
  if (expires - issued > 86400 * 1000) throw new Error('owner launch assertion window exceeds 24 hours')
  return value as OwnerLaunchAssertion
}
