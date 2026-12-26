import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {
  OWNER_ONLY_STORE_SELECT,
  loadOwnerOnlyStateForSession,
  ownerOnlyStoreCanonicalJson,
  ownerOnlyStoreEnabled,
  ownerOnlyStoreSha256Json,
  ownerOnlyStoreStateSha256,
} from '../src/lib/owner-only-pilot-store'

const stateUrl = new URL('./fixtures/owner-only-pilot-actual-shape/signed-state-v3.json', import.meta.url)
const rawBytes = readFileSync(stateUrl)
// Canonical fixture digests (review-release-media signed-state-v3; meta file is not part of the repo-local fixture).
const meta = {canonicalPayloadSha256: 'a9b1c2ae9cecad509b41558dbff047e069bcaa99a4910fd3b5ef50e1820975ce',
  stateFileSha256: 'f65a1079c41831bc2664eded9ccc114ccdaaa09451b8c88ccfbe9ef4e538d5f5'}
const baseState = JSON.parse(rawBytes.toString('utf8')) as any
const NOW_MS = 1798311600000 // 2026-12-26T19:00:00Z
const OBSERVED = '2026-12-26T18:59:30Z'
const FRESH = '2026-12-26T19:04:30Z'

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex')

function baseSession(): any {
  return {id: baseState.authorization.scope.installationId, epoch: String(baseState.authorization.scope.installationEpoch),
    release_hash: baseState.authorization.scope.activeReleaseDigest, scope: {...baseState.authorization.scope},
    owner_hash: 'blah', token_hash: 'abc', tab_hash: 'def', sealed: 'synthetic'}
}

function stateVariant(mutate?: (s: any) => void) {
  const s = structuredClone(baseState)
  if (mutate) mutate(s)
  const bytes = Buffer.from(ownerOnlyStoreCanonicalJson(s) + '\n', 'utf8')
  return {state: s, bytes: bytes, stateSha: ownerOnlyStoreStateSha256(s), fileSha: sha(bytes),
    expires: s.authorization.expiresAt}
}

function rowFor(sv = stateVariant()): any {
  const sc = sv.state.authorization.scope
  return {
    installation_id: sc.installationId, installation_epoch: sc.installationEpoch,
    active_release_digest: sc.activeReleaseDigest,
    state_sha256: sv.stateSha, state_file_sha256: sv.fileSha, state_bytes: sv.bytes,
    authorization_expires_at: new Date(sv.expires), observed_at: new Date(OBSERVED),
    fresh_until: new Date(FRESH), revoked: false,
    installation_active: true, installation_current_epoch: sc.installationEpoch,
    installation_current_release: sc.activeReleaseDigest,
  }
}

function fakeQuery(row: any, calls: any[] = []) {
  const fn = async (text: string, params: readonly unknown[]) => {
    calls.push({text, params})
    return {rows: row === null ? [] : [row]}
  }
  return Object.assign(fn, {calls})
}

test('valid current store row returns signed state with fresh observation revocation', async () => {
  const row = rowFor()
  const calls: any[] = []
  const q = fakeQuery(row, calls)
  const result = await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, q)
  assert.ok(result)
  assert.deepEqual(result!.authorization, baseState.authorization)
  assert.deepEqual(result!.operatorSignature, baseState.operatorSignature)
  assert.deepEqual(result!.revocation, {revoked: false,
    installationEpoch: baseState.authorization.scope.installationEpoch,
    activeReleaseDigest: baseState.authorization.scope.activeReleaseDigest,
    checkedAt: new Date(OBSERVED).toISOString()})
  assert.deepEqual(calls[0].params, [baseSession().id,
    baseState.authorization.scope.installationEpoch,
    baseState.authorization.scope.activeReleaseDigest])
})

test('SQL calls the security-definer reader and migration contains every invariant', () => {
  assert.match(OWNER_ONLY_STORE_SELECT, /owner_only_pilot_runtime_read/)
  assert.ok(!/INSERT|UPDATE|DELETE|ALTER|DROP/i.test(OWNER_ONLY_STORE_SELECT))
  const migration = readFileSync(new URL('../migration-owner-only-pilot-store.sql', import.meta.url), 'utf8')
  assert.ok(!/p_now_ms/.test(migration)) // DB clock, not client time
  for (const text of ['o.revoked IS FALSE', 'fresh_until >', 'observed_at <=',
    'authorization_expires_at >', 'installation_active IS TRUE',
    'installation_current_epoch =', 'installation_current_release =', 'v.installation_id = p_installation_id',
    'v.installation_epoch = p_installation_epoch', 'v.active_release_digest = p_active_release_digest', 'SECURITY DEFINER',
    'SET search_path = public, pg_temp', 'BEFORE TRUNCATE', 'ON DELETE RESTRICT', "'ats_owner_only_reader'", "'ats_owner_only_login'"]) {
    assert.ok(migration.includes(text), text)
  }
  assert.ok(!/UPDATE\s+owner_only_pilot_state/i.test(migration))
})

test('no state cache: cold start and subsequent request both query the DB', async () => {
  let calls = 0
  const q = async () => { calls++; return {rows: [rowFor()]} }
  await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, q)
  await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, q)
  assert.equal(calls, 2)
})

test('missing context is null before any query', async () => {
  let calls = 0
  const q = async () => { calls++; return {rows: [rowFor()]} }
  for (const s of [null, {}, {id: 'x'}, {id: baseSession().id, epoch: 'x', release_hash: baseSession().release_hash},
    {id: baseSession().id, epoch: '0', release_hash: baseSession().release_hash},
    {id: baseSession().id, epoch: '7', release_hash: 'not-hex'}]) {
    assert.equal(await loadOwnerOnlyStateForSession(s as any, NOW_MS, q), null)
  }
  assert.equal(calls, 0)
})

test('cross-installation row is rejected', async () => {
  const row = rowFor(); row.installation_id = 'other-installation'
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(row)), null)
  const row2 = rowFor(); row2.installation_current_release = 'b'.repeat(64)
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(row2)), null)
})

test('expired authorization is null', async () => {
  const sv = stateVariant(s => { s.authorization.expiresAt = '2026-12-26T18:59:00Z' })
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(rowFor(sv))), null)
})

test('revoked or stale observation is null', async () => {
  for (const change of [
    (r: any) => { r.revoked = true },
    (r: any) => { r.fresh_until = new Date(NOW_MS - 1) },
    (r: any) => { r.observed_at = new Date(NOW_MS + 301000) },
    (r: any) => { r.fresh_until = new Date(new Date(r.observed_at).getTime() + 300001) },
  ]) {
    const row = rowFor(); change(row)
    assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(row)), null)
  }
})

test('tampered state bytes or digest mismatch is null', async () => {
  const sv = stateVariant()
  const row = rowFor(sv); row.state_sha256 = '0'.repeat(64)
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(row)), null)
  const row2 = rowFor(sv); row2.state_file_sha256 = '0'.repeat(64)
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(row2)), null)
  const row3 = rowFor(sv); const b = Buffer.from(row3.state_bytes); b[10] ^= 1; row3.state_bytes = b
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(row3)), null)
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(null as any)), null)
})

test('replacement/new observation returns the newly pointed state, not a cached old one', async () => {
  const sv2 = stateVariant(s => {
    s.authorization.issuedAt = '2026-12-26T18:30:00Z'
  })
  const first = await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(rowFor()))
  const second = await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, fakeQuery(rowFor(sv2)))
  assert.ok(first && second)
  assert.equal(first!.authorization.issuedAt, baseState.authorization.issuedAt)
  assert.equal(second!.authorization.issuedAt, '2026-12-26T18:30:00Z')
})

test('realistic session object with extra session fields is accepted (no client scope used)', async () => {
  const session = {...baseSession(), owner_hash: sha('owner@example.invalid'),
    owner_launch_assertion: {schema: 'ats.owner-launch-assertion.v1', version: 1},
    scope: {installationId: 'not-used-from-client-scope', epoch: 999}}
  const result = await loadOwnerOnlyStateForSession(session, NOW_MS, fakeQuery(rowFor()))
  assert.ok(result)
  assert.equal(result!.authorization.scope.installationId, baseSession().id)
})

test('query throw and malformed response fail closed to null', async () => {
  const boom = async () => { throw new Error('db down') }
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, boom), null)
  const weird = async () => ({rows: [rowFor(), rowFor()]})
  assert.equal(await loadOwnerOnlyStateForSession(baseSession(), NOW_MS, weird), null)
})

test('store is enabled only by explicit flag and separate URL', () => {
  const oldFlag = process.env.ATS_OWNER_ONLY_STORE
  const oldUrl = process.env.OWNER_ONLY_PILOT_DATABASE_URL
  try {
    delete process.env.ATS_OWNER_ONLY_STORE; delete process.env.OWNER_ONLY_PILOT_DATABASE_URL
    assert.equal(ownerOnlyStoreEnabled(), false)
    process.env.ATS_OWNER_ONLY_STORE = 'neon'
    assert.equal(ownerOnlyStoreEnabled(), false)
    process.env.OWNER_ONLY_PILOT_DATABASE_URL = 'postgres://reader@example.invalid/db'
    assert.equal(ownerOnlyStoreEnabled(), true)
  } finally {
    if (oldFlag === undefined) delete process.env.ATS_OWNER_ONLY_STORE; else process.env.ATS_OWNER_ONLY_STORE = oldFlag
    if (oldUrl === undefined) delete process.env.OWNER_ONLY_PILOT_DATABASE_URL; else process.env.OWNER_ONLY_PILOT_DATABASE_URL = oldUrl
  }
})

test('base signed state canonical digest matches its metadata (fixture sanity)', () => {
  assert.equal(ownerOnlyStoreStateSha256(baseState), meta.canonicalPayloadSha256)
  assert.equal(sha(rawBytes), meta.stateFileSha256)
  assert.ok(rawBytes[rawBytes.length - 1] === 0x0a)
})