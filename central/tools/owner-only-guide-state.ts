// Operator-side builder for the signed owner-only guide state. Never imported by app routes.
//
//   tsx tools/owner-only-guide-state.ts --packet P --release-public-key PEM --library DIR
//     --protected-receipt F --signing-receipt F --media-public-key PEM --owner-approval F
//     --media-key-file F --operator-public-key PEM (--dry-run | --operator-private-key F --out F)
//     [--ttl-seconds N]
//
// Env: DATABASE_URL (one read of the installation row) and the deployed ATS_MEDIA_* pins.
// It writes a file only; publishing it is owner_only_pilot_store_operator.py rotate|recover.
import {createPrivateKey,createPublicKey,sign,verify} from 'node:crypto'
import {existsSync,lstatSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {basename} from 'node:path'
import {isDeepStrictEqual,parseArgs} from 'node:util'
import {db} from '../src/lib/core'
import {releasePin,verifyIndex} from '../src/lib/media'
import {
  OWNER_ONLY_CLIPS,OWNER_ONLY_SERVED_EXTENSIONS,OWNER_ONLY_STATE_SCHEMA,issueOwnerOnlyAuthorization,
  ownerOnlyCanonicalJson,ownerOnlyGate,ownerOnlyScopeFromSession,ownerOnlySha256Bytes as sha,
  ownerOnlySha256Json,type OwnerOnlySession,
} from '../src/lib/owner-only-pilot'
import {readActualOwnerOnlyArtifacts} from '../src/lib/owner-only-pilot-reader'
import {loadOwnerOnlyStateForSession,ownerOnlyStoreStateSha256} from '../src/lib/owner-only-pilot-store'

const MAX_CLOCK_DIFFERENCE_SECONDS = 60
const MAX_STATE_BYTES = 131072 // owner_only_pilot_state.state_bytes check

class Refusal extends Error {}
function need(ok: unknown, why: string): asserts ok { if (!ok) throw new Refusal(why) }

// JSON.parse errors quote the file, and the packet holds service keys: never pass them on.
function json(path: string, label: string): any {
  const text = readFileSync(path, 'utf8')
  try { return JSON.parse(text) } catch { throw new Refusal(label + ' is not valid JSON') }
}

function spki(key: ReturnType<typeof createPublicKey>) {
  need(key.asymmetricKeyType === 'ed25519', 'key is not Ed25519')
  return sha(key.export({type: 'spki', format: 'der'}))
}

function ownerOnlyFile(path: string, label: string) {
  const info = lstatSync(path)
  need(info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077),
    label + ' must be a regular file readable by its owner only')
  return readFileSync(path, 'utf8')
}

let given: Record<string, unknown> = {}

async function run() {
  const names = ['packet', 'release-public-key', 'library', 'protected-receipt', 'signing-receipt',
    'media-public-key', 'owner-approval', 'media-key-file', 'operator-public-key', 'operator-private-key',
    'out', 'ttl-seconds']
  const {values} = parseArgs({options: {'dry-run': {type: 'boolean'},
    ...Object.fromEntries(names.map(n => [n, {type: 'string' as const}]))}})
  given = values
  const arg = (name: string) => {
    const value = (values as Record<string, unknown>)[name]
    need(typeof value === 'string' && value, '--' + name + ' is required')
    return value
  }
  const dryRun = values['dry-run'] === true
  const out = dryRun ? '' : arg('out')
  need(dryRun || !existsSync(out), 'output already exists; it is never overwritten')
  const ttlSeconds = Number((values as Record<string, unknown>)['ttl-seconds'] ?? 86400)

  // The given release: signature, then the profile it pins. Only these three packet fields are used.
  const packet = json(arg('packet'), 'packet')
  const releaseRaw: string = packet.AD_TO_TEXT_RELEASE
  const releaseKey = createPublicKey(readFileSync(arg('release-public-key'), 'utf8'))
  need(releaseKey.asymmetricKeyType === 'ed25519' && typeof releaseRaw === 'string' &&
    verify(null, Buffer.from(releaseRaw), releaseKey,
      Buffer.from(String(packet.AD_TO_TEXT_RELEASE_SIGNATURE), 'base64')), 'release signature does not verify')
  const release = JSON.parse(releaseRaw)
  need(release.schema === 'ats.release.v1' && release.channel === 'pilot' && release.guideHash === '',
    'release is not a signed pilot release with an empty guideHash')
  need(typeof packet.AD_TO_TEXT_LOCATIONS === 'string' && sha(packet.AD_TO_TEXT_LOCATIONS) === release.profileHash,
    'profile is not the one this release pins')
  const profiles = JSON.parse(packet.AD_TO_TEXT_LOCATIONS)
  need(Array.isArray(profiles) && profiles.length === 1, 'expected exactly one profile')
  const profile = profiles[0]
  need(profile.enabled === true && profile.pilotOnly === true && profile.ownerSubject && profile.ownerChatId,
    'profile is not an enabled pilot profile with an owner')
  const releaseDigest = sha(releaseRaw)

  // One real read of the registration, with the database clock.
  const {rows} = await db().query(
    'SELECT id,scope,owner_hash,release_hash,epoch,active,extract(epoch from now())::float8 AS db_now ' +
    'FROM installations WHERE id=$1', [profile.installationId])
  need(rows.length === 1, 'installation is not registered')
  const row = rows[0]
  need(row.active === true, 'installation is inactive')
  need(row.release_hash === releaseDigest, 'installation is registered to another release')
  need(row.owner_hash === sha(profile.ownerSubject), 'registered owner differs from the release profile')
  const {installationId, tenantId, companyId, locationId, workspaceId, permissionRevision, commandOrigin} = profile
  need(isDeepStrictEqual(row.scope, {installationId, tenantId, companyId, locationId, workspaceId,
    permissionRevision, origin: commandOrigin}), 'registered scope differs from the release profile')
  const now = Math.floor(Number(row.db_now))
  need(Math.abs(Date.now() / 1000 - now) <= MAX_CLOCK_DIFFERENCE_SECONDS,
    'this machine clock and the database clock differ by more than ' + MAX_CLOCK_DIFFERENCE_SECONDS + ' seconds')

  // The real guide files, checked by the product's own readers against the deployed pins.
  const mediaKeyHex = ownerOnlyFile(arg('media-key-file'), 'media key file').trim()
  const artifacts = readActualOwnerOnlyArtifacts({
    libraryDir: arg('library'), protectedReceiptPath: arg('protected-receipt'),
    signingReceiptPath: arg('signing-receipt'), mediaPublicKeyPath: arg('media-public-key'),
    ownerApprovalPath: arg('owner-approval'), expectedLocationId: locationId,
    // The folder is covered by the manifest's digest of this receipt; there is no separate pin.
    expectedFolderId: json(arg('protected-receipt'), 'protected receipt').folderId, mediaKeyHex,
  })
  const pin = releasePin()
  verifyIndex(artifacts.indexRaw, pin)

  // Same derivation as the product's owner login (invited-owner:<sha256 chat id>).
  const nowMs = now * 1000
  const ownerActorSha256 = sha('ats.owner-actor.v1\ninvited-owner:' + sha(String(profile.ownerChatId)))
  const session: OwnerOnlySession = {
    id: row.id, scope: row.scope, owner_hash: row.owner_hash, epoch: String(row.epoch), release_hash: releaseDigest,
    owner_launch_assertion: {schema: 'ats.owner-launch-assertion.v1', version: 1, ownerActorSha256,
      sessionKind: 'owner', ownerSubject: row.owner_hash, grantSha256: sha('self-check'), installationId: row.id,
      installationEpoch: Number(row.epoch), activeReleaseDigest: releaseDigest,
      issuedAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + 3600_000).toISOString()},
  }
  const scope = ownerOnlyScopeFromSession(session, release.centralOrigin, nowMs)
  const base = issueOwnerOnlyAuthorization(scope, {now, ttlSeconds,
    authorizationRef: artifacts.manifest.authorizationRef,
    ownerApprovalSha256: artifacts.manifest.ownerApprovalSha256})
  // issuanceId is what the store's recover command uses to refuse a replayed authorization.
  const authorization = {...base, issuanceId: ownerOnlySha256Json(base)}
  const signed = {schema: OWNER_ONLY_STATE_SCHEMA, authorization, assetBinding: artifacts.binding}
  const operatorPem = readFileSync(arg('operator-public-key'), 'utf8')
  const operatorKeyId = spki(createPublicKey(operatorPem))
  const summary = {releaseDigest, installationId: row.id, installationEpoch: Number(row.epoch),
    scopeSha256: authorization.scopeSha256, assetSetSha256: artifacts.binding.assetSetSha256,
    clips: OWNER_ONLY_CLIPS.length, servedFiles: Object.keys(artifacts.binding.blocks).length,
    authorizationRef: authorization.authorizationRef, issuedAt: authorization.issuedAt,
    expiresAt: authorization.expiresAt, operatorKeyId}
  if (dryRun) return console.log(JSON.stringify({ok: true, dryRun: true, wouldSign: summary}))

  const key = createPrivateKey(ownerOnlyFile(arg('operator-private-key'), 'operator private key'))
  need(spki(createPublicKey(key)) === operatorKeyId, 'operator private key does not match the operator public key')
  const state = {...signed,
    revocation: {revoked: false, installationEpoch: Number(row.epoch), activeReleaseDigest: releaseDigest,
      checkedAt: new Date(nowMs).toISOString()},
    operatorSignature: {algorithm: 'Ed25519', keyId: operatorKeyId,
      signature: sign(null, Buffer.from(ownerOnlyCanonicalJson(signed)), key).toString('base64')}}
  const bytes = Buffer.from(ownerOnlyCanonicalJson(state) + '\n')
  need(bytes.length <= MAX_STATE_BYTES, 'state is larger than the store accepts')

  // The product's loader and gate must accept these exact bytes for every served file.
  process.env.ATS_OWNER_ONLY_OPERATOR_PUBLIC_KEY = operatorPem
  const loaded = await loadOwnerOnlyStateForSession(session, nowMs, async () => ({rows: [{
    installation_id: row.id, installation_epoch: row.epoch, active_release_digest: releaseDigest,
    installation_current_epoch: row.epoch, installation_current_release: releaseDigest,
    installation_active: true, revoked: false, observed_at: new Date(nowMs),
    fresh_until: new Date(nowMs + 300_000), authorization_expires_at: authorization.expiresAt,
    state_sha256: ownerOnlyStoreStateSha256(state), state_file_sha256: sha(bytes), state_bytes: bytes}]}))
  need(loaded, "the product's state loader refused the output")
  for (const clip of OWNER_ONLY_CLIPS) for (const ext of OWNER_ONLY_SERVED_EXTENSIONS) {
    const result = ownerOnlyGate(session, {name: clip + '.' + ext, range: null},
      {state: loaded, now: nowMs, centralOrigin: release.centralOrigin})
    need(result.allow, "the product's gate refused " + clip + '.' + ext + (result.allow ? '' : ': ' + result.reason))
  }

  const partial = out + '.' + process.pid + '.partial'
  writeFileSync(partial, bytes, {flag: 'wx', mode: 0o600})
  renameSync(partial, out)
  console.log(JSON.stringify({ok: true, ...summary, out, stateSha256: ownerOnlyStoreStateSha256(state)}))
}

// An unhandled error object can carry the database address, password included: never let Node print one.
process.on('uncaughtException', () => { console.error('Refused: unexpected error'); process.exit(1) })

run().catch(e => {
  // Only our own and the product readers' messages reach the terminal. A file error quotes the path typed,
  // which may be an address or a key pasted in the wrong place: name the flag (or our own file name) instead.
  const flag = Object.keys(given).find(name => given[name] === e?.path)
  const known = e instanceof Refusal || /^(actual-shape reader|owner-only|Guide library)/.test(e?.message)
  console.error('Refused: ' + (typeof e?.path === 'string'
    ? e.code + (flag ? ': cannot read --' + flag : ': cannot use ' + basename(e.path))
    : known ? e.message : String(e?.code ?? e?.name ?? 'error')))
  process.exitCode = 1
}).finally(async () => {
  // db() itself throws on an address it cannot parse, so it sits inside the try.
  try { if (process.env.DATABASE_URL) await db().end() } catch { /* nothing to say */ }
})
