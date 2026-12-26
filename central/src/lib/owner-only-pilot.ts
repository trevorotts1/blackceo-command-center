/**
 * Owner-only pilot media readiness — central TypeScript integration (local/synthetic).
 *
 * This is the runtime gate that lets a single owner-only pilot installation serve
 * the 13 guide clips even when the stock production media gate (s.media_hash ===
 * ATS_MEDIA_MANIFEST_SHA256) is false. It is NOT a production release approval and
 * never changes the stock path: when ATS_OWNER_ONLY_STATE is unset the route keeps
 * its original behaviour.
 *
 * Trust model (server-side only — never from client JSON):
 *   - scope: derived from the authenticated installation row (s.scope, s.id,
 *     s.owner_hash, s.epoch, s.release_hash) plus the server's ATS_ORIGIN.
 *   - authorization: a server-issued, scoped record which must equal that scope
 *     exactly (scopeSha256) and be currently valid (issuedAt/expiresAt).
 *   - revocation: current server state (revoked, installation epoch, active
 *     release, checkedAt freshness).
 *   - asset binding: per-asset sha256/bytes/block hashes supplied by the
 *     operator-side adapter (strictly verified before use). It is validated
 *     once per state and only O(1) lookups happen on each Guide GET/range; no
 *     whole-library byte scan is repeated per range request.
 *
 * The module contains no owner-approval factory and never invents evidence.
 */
import {createHash,createPublicKey,verify} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {validateOwnerLaunchAssertion,type OwnerLaunchAssertion} from './owner-launch-assertion'

export const OWNER_ONLY_KIND = 'owner-only-pilot-media'
export const OWNER_ONLY_AUDIENCE = 'owner-only'
export const OWNER_ONLY_CAPABILITY = 'owner-only-pilot-media'
export const OWNER_ONLY_GUIDE_BASE = '/api/ad-to-text/guides'
export const OWNER_ONLY_STATE_SCHEMA = 'ats.owner-only-pilot-media-runtime-state.v1'
export const OWNER_ONLY_AUTHORIZATION_SCHEMA = 'ats.owner-only-pilot-media-owner-authorization.v1'
export const OWNER_ONLY_BLOCK_BYTES = 262144
export const OWNER_ONLY_MAX_SKEW_SECONDS = 300

export const OWNER_ONLY_CLIPS = [
  'offer', 'audience', 'goal', 'line', 'draft', 'reply', 'voice',
  'objection', 'destination', 'style', 'review', 'qualify', 'sale',
] as const
export const OWNER_ONLY_FILE_EXTENSIONS = ['mp4', 'jpg', 'vtt', 'txt'] as const
export const OWNER_ONLY_SERVED_EXTENSIONS = ['mp4', 'jpg', 'vtt'] as const
export const OWNER_ONLY_FILE_LIMITS: Record<string, number> = {
  mp4: 120 * 1024 * 1024, jpg: 8 * 1024 * 1024, vtt: 64 * 1024, txt: 64 * 1024,
}
export const OWNER_ONLY_DURATION_MAX_MS = 45000

export type OwnerOnlyScope = {
  kind: string; audience: string; capability: string
  centralOrigin: string; commandOrigin: string
  tenantId: string; companyId: string; installationId: string; workspaceId: string
  locationId: string; ownerSubject: string; ownerIdentitySha256: string
  permissionRevision: string
  installationEpoch: number; activeReleaseDigest: string
}
export type OwnerOnlyAuthorization = {
  schema: string; kind: string; audience: string; capability: string
  ownerSubject: string; scope: OwnerOnlyScope; scopeSha256: string
  authorizationRef: string; ownerApprovalSha256: string
  issuedAt: string; expiresAt: string
}
export type OwnerOnlyRevocation = {
  revoked: boolean; installationEpoch: number; activeReleaseDigest: string; checkedAt: string
}
export type OwnerOnlyFile = {sha256: string; bytes: number}
export type OwnerOnlyClip = {
  durationMs: number; scriptSha256: string; files: Record<string, OwnerOnlyFile>
}
export type OwnerOnlyAssetBinding = {
  assetSetSha256: string; blockBytes: number
  blocks: Record<string, string[]>; clips: Record<string, OwnerOnlyClip>
  indexSha256?: string; manifestSha256?: string
  signingKeySpkiSha256?: string; preReleaseSha256?: string
  privateInterviewSha256?: string; protectedGhlReceiptSha256?: string
}
export type OwnerOnlyState = {
  schema: string
  authorization: OwnerOnlyAuthorization
  revocation: OwnerOnlyRevocation
  assetBinding: OwnerOnlyAssetBinding
}
export type OwnerOnlySession = {
  id: string; scope: Record<string, string>; owner_hash: string
  epoch: string; release_hash: string
  owner_launch_assertion?: OwnerLaunchAssertion
}
export type OwnerOnlyTarget = {name: string; range: string | null}
export type OwnerOnlyGateResult =
  | {allow: true; guideBase: string; scopeSha256: string
     asset: {name: string; sha256: string; bytes: number; blocks: number} | null}
  | {allow: false; guideBase: ''; reason: string}

/** Test/operations counters: prove that binding validation is cached, not per range. */
export const ownerOnlyStats = {stateReads: 0, bindingValidations: 0, assetChecks: 0}

const HEX64 = /^[0-9a-f]{64}$/
const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v)
const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const isText = (v: unknown, max = 256): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)

const SCOPE_KEYS = [
  'kind', 'audience', 'capability', 'centralOrigin', 'commandOrigin',
  'tenantId', 'companyId', 'installationId', 'workspaceId', 'locationId',
  'ownerSubject', 'ownerIdentitySha256', 'permissionRevision', 'installationEpoch', 'activeReleaseDigest',
].sort()

function canonicalValue(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalValue).join(',') + ']'
  if (isObject(value)) {
    const keys = Object.keys(value).sort()
    const out: string[] = []
    for (const k of keys) {
      if (value[k] === undefined) throw new Error('undefined value')
      out.push(JSON.stringify(k) + ':' + canonicalValue(value[k]))
    }
    return '{' + out.join(',') + '}'
  }
  throw new Error('unsupported canonical value')
}
export function ownerOnlyCanonicalJson(value: unknown): string {return canonicalValue(value)}
export function ownerOnlySha256Json(value: unknown): string {
  return createHash('sha256').update(canonicalValue(value), 'utf8').digest('hex')
}
export function ownerOnlySha256Bytes(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}
export function ownerOnlyBlocksFor(data: Uint8Array): string[] {
  const out: string[] = []
  for (let i = 0; i < data.length; i += OWNER_ONLY_BLOCK_BYTES) {
    out.push(ownerOnlySha256Bytes(data.subarray(i, Math.min(i + OWNER_ONLY_BLOCK_BYTES, data.length))))
  }
  return out
}
export function ownerOnlyAssetSetDigest(binding: Pick<OwnerOnlyAssetBinding, 'clips'|'blocks'|'blockBytes'>): string {
  return ownerOnlySha256Json({clips: binding.clips, blocks: binding.blocks, blockBytes: binding.blockBytes})
}

function timestampSeconds(v: unknown): number | null {
  if (typeof v !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(v)) return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? t / 1000 : null
}
function isCanonicalOrigin(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 512) return false
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && u.origin === v && !u.hostname.endsWith('.') &&
      !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash
  } catch {return false}
}

/** Validate a scope in isolation. Throws Error with a reason. */
export function validateOwnerOnlyScope(scope: unknown): asserts scope is OwnerOnlyScope {
  if (!isObject(scope)) throw new Error('owner-only scope is missing')
  if (Object.keys(scope).sort().join(',') !== SCOPE_KEYS.join(',')) {
    throw new Error('owner-only scope fields are not exact')
  }
  if (scope.kind !== OWNER_ONLY_KIND || scope.audience !== OWNER_ONLY_AUDIENCE ||
      scope.capability !== OWNER_ONLY_CAPABILITY) throw new Error('owner-only scope kind/capability is wrong')
  if (!isCanonicalOrigin(scope.centralOrigin) || !isCanonicalOrigin(scope.commandOrigin) ||
      scope.centralOrigin === scope.commandOrigin) {
    throw new Error('owner-only scope needs two distinct canonical HTTPS origins')
  }
  for (const key of ['tenantId', 'companyId', 'installationId', 'workspaceId', 'locationId',
    'ownerSubject', 'permissionRevision'] as const) {
    if (!isText(scope[key], 512)) throw new Error('owner-only scope ' + key + ' is invalid')
  }
  if (!isHex64(scope.ownerIdentitySha256)) throw new Error('owner-only scope ownerIdentitySha256 is invalid')
  if (scope.permissionRevision.startsWith('setup-')) {
    throw new Error('a setup-only permission revision cannot authorize owner-only media')
  }
  if (!isInt(scope.installationEpoch) || scope.installationEpoch < 1) {
    throw new Error('owner-only scope installationEpoch is invalid')
  }
  if (!isHex64(scope.activeReleaseDigest)) throw new Error('owner-only scope activeReleaseDigest is invalid')
}

/** Server-derived scope. It never reads client-supplied scope JSON. */
export function ownerOnlyScopeFromSession(session: OwnerOnlySession, centralOrigin: string, nowMs: number = Date.now()): OwnerOnlyScope {
  const sc = session.scope || {}
  // Owner-launch provenance is REQUIRED (review-integration v1 assertion). A legacy
  // or unmarked session has no assertion and is denied -> guideBase stays ''.
  const launch = validateOwnerLaunchAssertion(session.owner_launch_assertion, {
    installationId: session.id, installationEpoch: Number(session.epoch),
    activeReleaseDigest: session.release_hash, ownerSubject: session.owner_hash,
  }, nowMs)
  const scope: OwnerOnlyScope = {
    kind: OWNER_ONLY_KIND,
    audience: OWNER_ONLY_AUDIENCE,
    capability: OWNER_ONLY_CAPABILITY,
    centralOrigin,
    commandOrigin: sc.origin ?? '',
    tenantId: sc.tenantId ?? '',
    companyId: sc.companyId ?? '',
    installationId: session.id,
    workspaceId: sc.workspaceId ?? '',
    locationId: sc.locationId ?? '',
    ownerSubject: session.owner_hash,
    ownerIdentitySha256: launch.ownerActorSha256,
    permissionRevision: sc.permissionRevision ?? '',
    installationEpoch: Number(session.epoch),
    activeReleaseDigest: session.release_hash ?? '',
  }
  validateOwnerOnlyScope(scope)
  return scope
}

/** Build a server-issued, scoped authorization record for a derived scope. */
export function issueOwnerOnlyAuthorization(scope: OwnerOnlyScope, opts: {
  now: number; ttlSeconds?: number; authorizationRef: string; ownerApprovalSha256: string
}): OwnerOnlyAuthorization {
  validateOwnerOnlyScope(scope)
  if (!isText(opts.authorizationRef, 512)) throw new Error('owner-only authorizationRef is required')
  if (!isHex64(opts.ownerApprovalSha256)) throw new Error('owner-only ownerApprovalSha256 is invalid')
  const ttl = opts.ttlSeconds ?? 3600
  if (!isInt(ttl) || ttl <= 0 || ttl > 86400) throw new Error('owner-only authorization ttl is out of range')
  return {
    schema: OWNER_ONLY_AUTHORIZATION_SCHEMA,
    kind: OWNER_ONLY_KIND, audience: OWNER_ONLY_AUDIENCE, capability: OWNER_ONLY_CAPABILITY,
    ownerSubject: scope.ownerSubject,
    scope,
    scopeSha256: ownerOnlySha256Json(scope),
    authorizationRef: opts.authorizationRef,
    ownerApprovalSha256: opts.ownerApprovalSha256,
    issuedAt: new Date(opts.now * 1000).toISOString(),
    expiresAt: new Date((opts.now + ttl) * 1000).toISOString(),
  }
}

/** Validate the operator-supplied asset binding structure and hash over the whole set. */
export function validateOwnerOnlyAssetBinding(binding: unknown): asserts binding is OwnerOnlyAssetBinding {
  ownerOnlyStats.bindingValidations += 1
  if (!isObject(binding)) throw new Error('owner-only asset binding is missing')
  if (binding.blockBytes !== OWNER_ONLY_BLOCK_BYTES) throw new Error('owner-only asset blockBytes is wrong')
  if (!isHex64(binding.assetSetSha256)) throw new Error('owner-only assetSetSha256 is invalid')
  for (const key of ['indexSha256', 'manifestSha256', 'signingKeySpkiSha256', 'preReleaseSha256',
    'privateInterviewSha256', 'protectedGhlReceiptSha256']) {
    if (binding[key] !== undefined && !isHex64(binding[key])) throw new Error('owner-only binding ' + key + ' is invalid')
  }
  const clips = binding.clips
  if (!isObject(clips) || Object.keys(clips).sort().join(',') !== [...OWNER_ONLY_CLIPS].sort().join(',')) {
    throw new Error('owner-only asset binding clips are not the exact thirteen guide ids')
  }
  for (const ident of OWNER_ONLY_CLIPS) {
    const clip = clips[ident]
    if (!isObject(clip)) throw new Error('owner-only binding clip ' + ident + ' is missing')
    if (Object.keys(clip).sort().join(',') !== 'durationMs,files,scriptSha256') {
      throw new Error('owner-only binding clip ' + ident + ' fields are not exact')
    }
    if (!isInt(clip.durationMs) || clip.durationMs <= 0 || clip.durationMs > OWNER_ONLY_DURATION_MAX_MS) {
      throw new Error('owner-only binding clip ' + ident + ' durationMs is out of range')
    }
    if (!isHex64(clip.scriptSha256)) throw new Error('owner-only binding clip ' + ident + ' scriptSha256 is invalid')
    if (!isObject(clip.files) || Object.keys(clip.files).sort().join(',') !== [...OWNER_ONLY_FILE_EXTENSIONS].sort().join(',')) {
      throw new Error('owner-only binding clip ' + ident + ' files are not the exact four extensions')
    }
    for (const ext of OWNER_ONLY_FILE_EXTENSIONS) {
      const entry = clip.files[ext]
      if (!isObject(entry) || Object.keys(entry).sort().join(',') !== 'bytes,sha256') {
        throw new Error('owner-only binding ' + ident + '.' + ext + ' fields are not exact')
      }
      if (!isHex64(entry.sha256)) throw new Error('owner-only binding ' + ident + '.' + ext + ' sha256 is invalid')
      if (!isInt(entry.bytes) || entry.bytes <= 0 || entry.bytes > OWNER_ONLY_FILE_LIMITS[ext]) {
        throw new Error('owner-only binding ' + ident + '.' + ext + ' bytes is out of range')
      }
    }
  }
  const blocks = binding.blocks
  const wanted = new Set<string>()
  for (const ident of OWNER_ONLY_CLIPS) for (const ext of OWNER_ONLY_SERVED_EXTENSIONS) wanted.add(ident + '.' + ext)
  if (!isObject(blocks) || Object.keys(blocks).sort().join(',') !== [...wanted].sort().join(',')) {
    throw new Error('owner-only asset binding blocks do not cover the 39 served assets exactly')
  }
  for (const name of wanted) {
    const [ident, ext] = name.split('.')
    const hashes = blocks[name]
    const expected = Math.ceil(clips[ident].files[ext].bytes / binding.blockBytes)
    if (!Array.isArray(hashes) || hashes.length !== expected ||
        !hashes.every((x: unknown) => isHex64(x))) {
      throw new Error('owner-only asset binding block hashes differ for ' + name)
    }
  }
  if (ownerOnlyAssetSetDigest({clips: binding.clips, blocks: binding.blocks, blockBytes: binding.blockBytes}) !== binding.assetSetSha256) {
    throw new Error('owner-only assetSetSha256 does not match the pinned clips/blocks')
  }
}

/** Bound for both resource and memory: a range must be one well-formed bytes span. */
export function ownerOnlyTargetFrom(scope: OwnerOnlyScope, binding: OwnerOnlyAssetBinding,
  target: OwnerOnlyTarget): {name: string; sha256: string; bytes: number; blocks: number; status: 200 | 206} {
  if (!isObject(target) || typeof target.name !== 'string') throw new Error('owner-only target is missing')
  const match = /^([a-z]+)\.(mp4|jpg|vtt)$/.exec(target.name)
  if (!match || !(OWNER_ONLY_CLIPS as readonly string[]).includes(match[1])) {
    throw new Error('owner-only target is not a served guide asset')
  }
  const ident = match[1], ext = match[2] as 'mp4' | 'jpg' | 'vtt'
  const clip = binding.clips[ident]
  if (!clip) throw new Error('owner-only target clip is not bound')
  const file = clip.files[ext]
  if (!file) throw new Error('owner-only target format is not bound')
  const blocks = binding.blocks[target.name]
  if (!blocks || blocks.length !== Math.ceil(file.bytes / OWNER_ONLY_BLOCK_BYTES)) {
    throw new Error('owner-only target block binding is inconsistent')
  }
  let status: 200 | 206 = 200
  if (target.range !== null && target.range !== undefined) {
    // Same bytes grammar as lib/media extent(): single bytes=a-b / a- / -suffix span.
    const m = /^bytes=(\d*)-(\d*)$/i.exec(target.range.trim())
    if (!m || (!m[1] && !m[2])) throw new Error('owner-only range is invalid')
    const left = Number(m[1]), right = Number(m[2])
    if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) throw new Error('owner-only range is unsafe')
    if (!m[1]) {
      if (!right) throw new Error('owner-only range is invalid')
    } else if (m[2] && left > Math.min(file.bytes - 1, right)) throw new Error('owner-only range is unsatisfiable')
    status = 206
  }
  ownerOnlyStats.assetChecks += 1
  return {name: target.name, sha256: file.sha256, bytes: file.bytes, blocks: blocks.length, status}
}


/** Operator signature envelope (agreed with review-release-media): signed, read-only state. */
export type OwnerOnlyOperatorSignature = {algorithm: string; keyId: string; signature: string}

let operatorKeyCache: {pem: string; key: any; digest: string} | null = null

function ownerOnlyOperatorKey(): {key: any; digest: string} | null {
  const pem = process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY
  if (!pem || !pem.trim()) return null
  if (operatorKeyCache && operatorKeyCache.pem === pem) return operatorKeyCache
  try {
    const key = createPublicKey(pem.replace(/\\n/g, '\n'))
    if (key.asymmetricKeyType !== 'ed25519') return null
    const digest = createHash('sha256').update(key.export({type: 'spki', format: 'der'})).digest('hex')
    operatorKeyCache = {pem, key, digest}
    return operatorKeyCache
  } catch {return null}
}

/**
 * The state is issued OFFLINE by the trusted operator and is read-only at runtime.
 * The operator Ed25519 public key is pinned by env; state without a valid signature
 * is never accepted (no user-provided state / no bare assertions).
 */
export function verifyOwnerOnlyOperatorSignature(state: unknown): {ok: boolean; reason: string} {
  const op = ownerOnlyOperatorKey()
  if (!op) return {ok: false, reason: 'operator public key is not configured'}
  if (!isObject(state)) return {ok: false, reason: 'state is not an object'}
  const sig = state.operatorSignature as OwnerOnlyOperatorSignature | undefined
  if (!isObject(sig)) return {ok: false, reason: 'operator signature is missing'}
  if (sig.algorithm !== 'Ed25519') return {ok: false, reason: 'operator signature algorithm is not Ed25519'}
  if (sig.keyId !== op.digest) return {ok: false, reason: 'operator signature keyId is not the pinned operator key'}
  if (typeof sig.signature !== 'string' || sig.signature.length === 0) {
    return {ok: false, reason: 'operator signature is missing'}
  }
  let canonical: string
  try {
    // The operator signature covers the signed evidence: state minus operatorSignature AND
    // minus the mutable short-lived revocation observation (loader supplies that fresh).
    const rest: Record<string, unknown> = {...(state as Record<string, unknown>)}
    delete rest.operatorSignature
    delete rest.revocation
    canonical = ownerOnlyCanonicalJson(rest)
  } catch (e) {
    return {ok: false, reason: 'state cannot be canonicalized: ' + (e as Error).message}
  }
  try {
    const bytes = Buffer.from(sig.signature, 'base64')
    if (bytes.length !== 64) return {ok: false, reason: 'operator signature is not 64 bytes'}
    return verify(null, Buffer.from(canonical, 'utf8'), op.key, bytes)
      ? {ok: true, reason: 'operator signature verified'}
      : {ok: false, reason: 'operator signature does not verify under the pinned operator key'}
  } catch {return {ok: false, reason: 'operator signature could not be verified'}}
}

let stateCache: {raw: string; state: OwnerOnlyState | null} | null = null
let spkiCache: {pem: string; digest: string | null} | null = null

function pinnedMediaSpkiSha256(): string | null {
  const pem = process.env.ATS_MEDIA_PUBLIC_KEY
  if (!pem) return null
  if (spkiCache && spkiCache.pem === pem) return spkiCache.digest
  try {
    const key = createPublicKey(pem.replace(/\\n/g, '\n'))
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519')
    const der = key.export({type: 'spki', format: 'der'})
    const digest = createHash('sha256').update(der).digest('hex')
    spkiCache = {pem, digest}
    return digest
  } catch {
    spkiCache = {pem, digest: null}
    return null
  }
}


/** Read the server-side owner-only state. No client input is consulted. */
export function loadOwnerOnlyState(): OwnerOnlyState | null {
  const path = process.env.ATS_OWNER_ONLY_STATE
  if (!path || !path.trim()) return null
  try {
    ownerOnlyStats.stateReads += 1
    const raw = readFileSync(path, 'utf8')
    if (stateCache && stateCache.raw === raw) return stateCache.state
    let state: OwnerOnlyState | null = null
    try {state = JSON.parse(raw) as OwnerOnlyState} catch {state = null}
    stateCache = {raw, state}
    return state
  } catch {return null}
}

export function ownerOnlyEnabled(): boolean {
  // Explicit, off-by-default owner-only pilot switch (separate from stock media).
  return process.env.ATS_OWNER_ONLY_PILOT === '1' || process.env.ATS_OWNER_ONLY_STORE === 'neon'
}

export function resetOwnerOnlyCaches(): void {
  stateCache = null
  validatedBindings = new WeakSet()
  ownerOnlyStats.stateReads = 0
  ownerOnlyStats.bindingValidations = 0
  ownerOnlyStats.assetChecks = 0
}

// Binding validation is cached by object identity (the state object is cached by
// exact raw file content), so repeated range requests do not re-scan the library.
let validatedBindings = new WeakSet<object>()

const deny = (reason: string): OwnerOnlyGateResult => ({allow: false, guideBase: '', reason})

/**
 * Gate one owner-only Guide request (or a session-form base lookup when target is null).
 * Server-side only; never throws. Every failure returns guideBase ''.
 */
export function ownerOnlyGate(session: OwnerOnlySession, target: OwnerOnlyTarget | null = null,
  options: {now?: number; centralOrigin?: string; state?: OwnerOnlyState | null} = {}): OwnerOnlyGateResult {
  try {
    const now = (options.now ?? Date.now()) / 1000
    // The state always comes from the server-only store (owner-only-pilot-store.ts),
    // never from a browser value or a local state file in the deployed path.
    const state = options.state ?? null
    if (!state || !isObject(state)) return deny('owner-only state is unavailable')
    if (state.schema !== OWNER_ONLY_STATE_SCHEMA) return deny('owner-only state schema is not recognized')
    const operatorCheck = verifyOwnerOnlyOperatorSignature(state)
    if (!operatorCheck.ok) return deny('owner-only operator signature rejected: ' + operatorCheck.reason)
    const auth = state.authorization
    if (!isObject(auth) || auth.schema !== OWNER_ONLY_AUTHORIZATION_SCHEMA) return deny('owner-only authorization is missing')
    if (auth.kind !== OWNER_ONLY_KIND || auth.audience !== OWNER_ONLY_AUDIENCE ||
        auth.capability !== OWNER_ONLY_CAPABILITY) return deny('owner-only authorization capability is wrong')

    const centralOrigin = options.centralOrigin ?? (process.env.ATS_ORIGIN ?? '')
    let scope: OwnerOnlyScope
    try {scope = ownerOnlyScopeFromSession(session, centralOrigin, options.now ?? Date.now())} catch (e) {
      return deny('owner-only scope cannot be derived: ' + (e as Error).message)
    }
    const scopeSha = ownerOnlySha256Json(scope)
    if (auth.scopeSha256 !== scopeSha) return deny('owner-only authorization scope differs')
    if (!isObject(auth.scope) || ownerOnlySha256Json(auth.scope) !== scopeSha) {
      return deny('owner-only authorization scope is not exact')
    }
    if (auth.ownerSubject !== scope.ownerSubject) return deny('owner-only authorization is for a different owner')
    if (!isText(auth.authorizationRef, 512) || !isHex64(auth.ownerApprovalSha256)) {
      return deny('owner-only authorization reference is invalid')
    }
    const issued = timestampSeconds(auth.issuedAt), expires = timestampSeconds(auth.expiresAt)
    if (issued === null || expires === null || expires <= issued || expires - issued > 86400) {
      return deny('owner-only authorization window is invalid')
    }
    if (now + OWNER_ONLY_MAX_SKEW_SECONDS < issued) return deny('owner-only authorization is not yet valid')
    if (now >= expires) return deny('owner-only authorization has expired')

    const rev = state.revocation
    if (!isObject(rev)) return deny('owner-only revocation state is missing')
    if (rev.revoked !== false) return deny('installation or release is revoked')
    if (rev.installationEpoch !== scope.installationEpoch) return deny('revocation installation epoch differs')
    if (rev.activeReleaseDigest !== scope.activeReleaseDigest) return deny('revocation active release differs')
    const checked = timestampSeconds(rev.checkedAt)
    if (checked === null || Math.abs(now - checked) > OWNER_ONLY_MAX_SKEW_SECONDS) {
      return deny('revocation state read is stale or in the future')
    }

    const binding = state.assetBinding
    if (!isObject(binding)) return deny('owner-only asset binding is missing')
    if (!isHex64(binding.assetSetSha256)) return deny('owner-only asset binding hash is invalid')
    if (!validatedBindings.has(binding)) {
      try {validateOwnerOnlyAssetBinding(binding)} catch (e) {
        return deny('owner-only asset binding rejected: ' + (e as Error).message)
      }
      validatedBindings.add(binding)
    }
    // Tie the normalized binding to the actual pinned release the serving library will
    // verify: same manifest/index digest, and the media-index signer SPKI digest.
    const pinManifest = process.env.ATS_MEDIA_MANIFEST_SHA256
    if (pinManifest && binding.manifestSha256 !== pinManifest) {
      return deny('owner-only asset binding manifest differs from the pinned release')
    }
    const pinIndex = process.env.ATS_MEDIA_INDEX_SHA256
    if (pinIndex && binding.indexSha256 !== pinIndex) {
      return deny('owner-only asset binding index differs from the pinned release')
    }
    const pinnedSpki = pinnedMediaSpkiSha256()
    if (pinnedSpki !== null && binding.signingKeySpkiSha256 !== pinnedSpki) {
      return deny('owner-only asset binding signing key differs from the pinned media key')
    }

    let asset: {name: string; sha256: string; bytes: number; blocks: number} | null = null
    if (target !== null) {
      try {
        const checkedTarget = ownerOnlyTargetFrom(scope, binding, target)
        asset = {name: checkedTarget.name, sha256: checkedTarget.sha256, bytes: checkedTarget.bytes,
          blocks: checkedTarget.blocks}
      } catch (e) {
        return deny('owner-only target rejected: ' + (e as Error).message)
      }
    }
    return {allow: true, guideBase: OWNER_ONLY_GUIDE_BASE, scopeSha256: scopeSha, asset}
  } catch (e) {
    return deny('owner-only gate error: ' + (e as Error).message)
  }
}