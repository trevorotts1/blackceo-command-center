import {createHash} from 'node:crypto'

/**
 * owner-only pilot runtime store (server-only, read-only).
 *
 * Replaces the local ATS_OWNER_ONLY_STATE file. Every call does ONE SELECT on
 * owner_only_pilot_runtime_v1 (a view over immutable operator-signed evidence
 * plus a short-lived revocation observation). No state caching, no writes,
 * no browser data, no secret values in the response.
 *
 * The operator signature is NOT verified here; it is verified by
 * verifyOwnerOnlyOperatorSignature in owner-only-pilot.ts after this loader
 * returns a state. The loader proves the state_sha256 canonical-payload digest
 * and exact state_file_sha256 bytes digest before returning anything.
 */

export const OWNER_ONLY_STORE_SCHEMA = 'ats.owner-only-pilot-media-runtime-state.v1'
export const OWNER_ONLY_STORE_FRESH_SECONDS = 300
export const OWNER_ONLY_STORE_ENV_URL = 'OWNER_ONLY_PILOT_DATABASE_URL'
export const OWNER_ONLY_STORE_FLAG = 'ATS_OWNER_ONLY_STORE'

export type OwnerOnlyStoreSession = {
  id: string
  epoch: string | number
  release_hash: string
  [k: string]: unknown
}

export type OwnerOnlyStoreState = {
  schema: string
  authorization: any
  revocation: any
  assetBinding: any
  operatorSignature?: any
  evidence?: any
  [k: string]: unknown
}

export type OwnerOnlyStoreQuery = (
  text: string,
  params: readonly unknown[],
) => Promise<{rows: readonly Record<string, unknown>[]}>

/**
 * Exact SELECT used by the loader. It calls the least-privilege SECURITY DEFINER
 * reader, which evaluates all time bounds with the DATABASE clock (now()).
 * The view joins state + observation + installations, so every request checks:
 *   - same installation (operation filter + view join),
 *   - installation currently active and epoch/release equal to the row,
 *   - observation exists, not revoked, observed_at not in the future beyond 300s,
 *   - fresh_until > now (stale observation -> no row),
 *   - authorization_expires_at > now.
 * An old/replaced state is not joined to the single observation row.
 */
export const OWNER_ONLY_STORE_SELECT = `
SELECT * FROM owner_only_pilot_runtime_read($1::text, $2::bigint, $3::text)
`
export function ownerOnlyStoreEnabled(): boolean {
  return process.env[OWNER_ONLY_STORE_FLAG] === 'neon' &&
    typeof process.env[OWNER_ONLY_STORE_ENV_URL] === 'string' &&
    process.env[OWNER_ONLY_STORE_ENV_URL]!.trim().length > 0
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function canonicalValue(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalValue).join(',') + ']'
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const out: string[] = []
    for (const k of Object.keys(obj).sort()) {
      if (obj[k] === undefined) throw new Error('undefined value')
      out.push(JSON.stringify(k) + ':' + canonicalValue(obj[k]))
    }
    return '{' + out.join(',') + '}'
  }
  throw new Error('unsupported canonical value')
}

export function ownerOnlyStoreCanonicalJson(value: unknown): string { return canonicalValue(value) }
export function ownerOnlyStoreSha256Json(value: unknown): string { return sha256Hex(canonicalValue(value)) }
export function ownerOnlyStoreStateSha256(state: Record<string, unknown>): string {
  const unsigned: Record<string, unknown> = {...state}
  delete unsigned.operatorSignature
  delete unsigned.revocation
  return ownerOnlyStoreSha256Json(unsigned)
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function timeMs(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const t = Date.parse(value)
    return Number.isFinite(t) ? t : null
  }
  return null
}

function bytesFrom(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  return null
}

let storePool: {query: (text: string, params: readonly unknown[]) => Promise<{rows: readonly Record<string, unknown>[]}>} | null = null

/** Lazily create the single least-privilege read pool from its own env. */
async function defaultQuery(): Promise<OwnerOnlyStoreQuery> {
  const url = process.env[OWNER_ONLY_STORE_ENV_URL]
  if (!url || !url.trim()) throw new Error('owner-only pilot store database URL is not configured')
  if (!storePool) {
    const parsed = new URL(url)
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname ||
        Array.from(parsed.searchParams.keys()).some(k => /^ssl/i.test(k))) {
      throw new Error('owner-only pilot store database URL is invalid')
    }
    const pg: any = await import('pg')
    const ca = process.env.ATS_DATABASE_CA?.replace(/\\n/g, '\n')
    storePool = new pg.Pool({
      connectionString: url,
      ssl: {rejectUnauthorized: true, ...(ca ? {ca} : {})},
      max: 2,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000,
      allowExitOnIdle: true,
      application_name: 'owner-only-pilot-runtime-reader',
    })
  }
  return (text, params) => storePool!.query(text, params)
}

/** For tests only: close the lazy read pool. No state cache exists to reset. */
export async function resetOwnerOnlyStoreForTests(): Promise<void> {
  if (storePool && typeof (storePool as any).end === 'function') {
    await (storePool as any).end().catch(() => {})
  }
  storePool = null
}

/**
 * Load exactly the active, non-revoked, current-epoch/release signed state for
 * this session; return null for every missing/stale/expired/revoked/mismatch.
 *
 * The optional query argument is only for tests; production uses the pinned
 * OWNER_ONLY_PILOT_DATABASE_URL read-only Pool. Never throws: all failures
 * become null so ownerOnlyGate returns deny + guideBase ''.
 */
export async function loadOwnerOnlyStateForSession(
  session: OwnerOnlyStoreSession,
  nowMs: number = Date.now(),
  query?: OwnerOnlyStoreQuery,
): Promise<OwnerOnlyStoreState | null> {
  try {
    if (!isRecord(session)) return null
    const id = session.id
    if (typeof id !== 'string' || !id.trim()) return null
    const epoch = Number(session.epoch)
    if (!Number.isSafeInteger(epoch) || epoch < 1) return null
    const release = session.release_hash
    if (!isHex64(release)) return null
    if (!Number.isFinite(nowMs)) return null

    const q = query ?? await defaultQuery()
    const result = await q(OWNER_ONLY_STORE_SELECT, [id, epoch, release])
    const rows = result?.rows
    if (!Array.isArray(rows) || rows.length !== 1) return null
    const row = rows[0]
    if (!isRecord(row)) return null

    if (row.installation_id !== id) return null
    if (Number(row.installation_epoch) !== epoch) return null
    if (row.active_release_digest !== release) return null
    if (Number(row.installation_current_epoch) !== epoch) return null
    if (row.installation_current_release !== release) return null
    if (row.installation_active !== true) return null
    if (row.revoked !== false) return null

    const observed = timeMs(row.observed_at)
    const freshUntil = timeMs(row.fresh_until)
    const expires = timeMs(row.authorization_expires_at)
    if (observed === null || freshUntil === null || expires === null) return null
    if (observed > nowMs + OWNER_ONLY_STORE_FRESH_SECONDS * 1000) return null
    if (freshUntil <= nowMs) return null
    if (freshUntil - observed > OWNER_ONLY_STORE_FRESH_SECONDS * 1000) return null
    if (expires <= nowMs) return null
    if (!isHex64(row.state_sha256) || !isHex64(row.state_file_sha256)) return null

    const stateBytes = bytesFrom(row.state_bytes)
    if (!stateBytes) return null
    if (sha256Hex(stateBytes) !== row.state_file_sha256) return null
    let parsed: any
    try { parsed = JSON.parse(stateBytes.toString('utf8')) } catch { return null }
    if (!isRecord(parsed) || parsed.schema !== OWNER_ONLY_STORE_SCHEMA) return null
    if (!isRecord(parsed.authorization) || !isRecord(parsed.authorization.scope)) return null
    if (!isRecord(parsed.operatorSignature)) return null
    if (parsed.authorization.schema !== 'ats.owner-only-pilot-media-owner-authorization.v1') return null
    if (ownerOnlyStoreStateSha256(parsed) !== row.state_sha256) return null
    if (parsed.authorization.scopeSha256 !== ownerOnlyStoreSha256Json(parsed.authorization.scope)) return null

    const scope = parsed.authorization.scope
    if (scope.installationId !== id) return null
    if (Number(scope.installationEpoch) !== epoch) return null
    if (scope.activeReleaseDigest !== release) return null
    const authExpires = timeMs(parsed.authorization.expiresAt)
    if (authExpires === null || authExpires <= nowMs) return null
    if (typeof parsed.authorization.issuedAt !== 'string') return null

    // The short-lived observation is NOT part of operator-signed evidence.
    // Replace the issuance-time revocation object before handing to the gate.
    return {...parsed, revocation: {
      revoked: false,
      installationEpoch: epoch,
      activeReleaseDigest: release,
      checkedAt: new Date(observed).toISOString(),
    }} as OwnerOnlyStoreState
  } catch {
    return null
  }
}
