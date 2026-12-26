/**
 * Actual-shape TypeScript reader for the owner-only pilot package (contract 1316).
 *
 * Replaces reliance on a pre-normalized gate context: reads the real
 * ad-to-text.guide-library.v1 manifest + the no-schema GHL protected receipt +
 * the signed index (reconstructed with commission.py _guide_index encoding) +
 * the pinned media public key, validates their actual shapes, and returns the
 * normalized assetBinding used by ownerOnlyGate.
 *
 * Read-only, no network, no DB. Synthetic fixture bytes only in tests.
 */
import {createHash, createPublicKey, verify} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {
  OWNER_ONLY_BLOCK_BYTES, OWNER_ONLY_CLIPS, OWNER_ONLY_FILE_EXTENSIONS,
  OWNER_ONLY_FILE_LIMITS, OWNER_ONLY_DURATION_MAX_MS, OwnerOnlyAssetBinding,
  ownerOnlyAssetSetDigest, ownerOnlyBlocksFor,
} from './owner-only-pilot'

const H64 = /^[0-9a-f]{64}$/
const TOKEN = /^[a-z0-9][a-z0-9._-]{0,79}$/
const ID = /^[A-Za-z0-9_-]{1,128}$/
const GHL_URL = /^https:\/\/(?:assets\.cdn\.filesafe\.space|storage\.googleapis\.com\/msgsndr)\/([A-Za-z0-9_-]+)\/media\/[A-Za-z0-9_-]{1,256}\.(?:mp4|txt)$/
const DELIVERY_URL = /^https:\/\/files\.leadconnectorhq\.com\/file\/([a-zA-Z0-9_-]{1,128})\/[a-zA-Z0-9_-]{1,256}\.(?:mp4|txt)$/
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

const fail = (message: string): never => { throw new Error('actual-shape reader: ' + message) }
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const exact = (value: unknown, keys: string[], what: string) => {
  if (!obj(value)) fail(what + ' is not an object')
  if (Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) fail(what + ' fields are not exact')
  return value as Record<string, any>
}
const isHex = (v: unknown): v is string => typeof v === 'string' && H64.test(v)
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)

/** Encoded protected .txt bytes for a plaintext size (ghl-protected.ts formula). */
export function actualProtectedEncoded(n: number): number { return Math.ceil((n + 28) / 3) * 4 }
export function actualProtectedStoredBytes(size: number): number {
  return Math.floor(size / OWNER_ONLY_BLOCK_BYTES) * actualProtectedEncoded(OWNER_ONLY_BLOCK_BYTES) +
    (size % OWNER_ONLY_BLOCK_BYTES ? actualProtectedEncoded(size % OWNER_ONLY_BLOCK_BYTES) : 0)
}

export type ActualGuideLibrary = {
  manifest: any
  manifestRaw: Buffer
  manifestSha256: string
  ownerApprovalSha256: string
  preReleaseSha256: string
  protectedGhlReceiptSha256: string
  authorizationRef: string
  clips: Record<string, {durationMs: number; scriptSha256: string; files: Record<string, {sha256: string; bytes: number}>}>
}

/** Strict reader for the real ad-to-text.guide-library.v1 signed manifest shape. */
export function validateActualGuideLibrary(manifestRaw: Buffer | string): ActualGuideLibrary {
  const raw = Buffer.isBuffer(manifestRaw) ? manifestRaw : Buffer.from(manifestRaw, 'utf8')
  let manifest: any
  try { manifest = JSON.parse(raw.toString('utf8')) } catch { fail('manifest is not JSON') }
  exact(manifest, ['schema', 'scriptRevision', 'version', 'language', 'presenterRevision', 'model',
    'state', 'clips', 'approvalBasis', 'authorizationRef', 'preReleaseSha256', 'protectedGhlReceiptSha256'], 'manifest')
  if (manifest.schema !== 'ad-to-text.guide-library.v1') fail('manifest schema is not ad-to-text.guide-library.v1')
  if (manifest.state !== 'approved') fail('manifest state is not approved')
  if (manifest.model !== 'happywan/video') fail('manifest model is not happywan/video')
  if (manifest.scriptRevision !== 'r2' || manifest.language !== 'en') fail('manifest revisions are not the r2/en shape')
  if (typeof manifest.version !== 'string' || !TOKEN.test(manifest.version)) fail('manifest version is invalid')
  if (typeof manifest.presenterRevision !== 'string' || !TOKEN.test(manifest.presenterRevision)) fail('presenterRevision is invalid')
  const basis = exact(manifest.approvalBasis, ['kind', 'scope', 'ownerApprovalSha256'], 'approvalBasis')
  if (basis.kind !== 'direct-owner-review-and-authorization') fail('approvalBasis kind is not the owner direct authorization')
  if (typeof basis.scope !== 'string' || !basis.scope.trim()) fail('approvalBasis scope is missing')
  if (!isHex(basis.ownerApprovalSha256)) fail('approvalBasis ownerApprovalSha256 is invalid')
  if (manifest.authorizationRef !== 'owner-review:sha256:' + basis.ownerApprovalSha256) fail('authorizationRef is not owner-review:sha256:<owner digest>')
  if (!isHex(manifest.preReleaseSha256) || !isHex(manifest.protectedGhlReceiptSha256)) fail('manifest root pins are invalid')

  const clips = manifest.clips
  if (!obj(clips) || Object.keys(clips).sort().join(',') !== [...OWNER_ONLY_CLIPS].sort().join(',')) {
    fail('manifest clips are not the exact 13 guide ids')
  }
  const out: ActualGuideLibrary['clips'] = {}
  for (const id of OWNER_ONLY_CLIPS) {
    const clip = exact(clips[id], ['state', 'scriptSha256', 'durationMs', 'reviewRef', 'authorizationRef', 'files'], 'clip ' + id)
    if (clip.state !== 'approved') fail('clip ' + id + ' is not approved')
    if (!isHex(clip.scriptSha256)) fail('clip ' + id + ' scriptSha256 is invalid')
    if (!isInt(clip.durationMs) || clip.durationMs <= 0 || clip.durationMs > OWNER_ONLY_DURATION_MAX_MS) fail('clip ' + id + ' durationMs is out of range')
    if (clip.authorizationRef !== manifest.authorizationRef) fail('clip ' + id + ' authorizationRef differs')
    if (clip.reviewRef !== clip.authorizationRef + '#' + id) fail('clip ' + id + ' reviewRef is not authorizationRef#id')
    if (!obj(clip.files) || Object.keys(clip.files).sort().join(',') !== [...OWNER_ONLY_FILE_EXTENSIONS].sort().join(',')) fail('clip ' + id + ' files are not the exact 4 extensions')
    const files: Record<string, {sha256: string; bytes: number}> = {}
    for (const ext of OWNER_ONLY_FILE_EXTENSIONS) {
      const entry = exact(clip.files[ext], ['sha256', 'bytes'], 'clip ' + id + '.' + ext)
      if (!isHex(entry.sha256)) fail('clip ' + id + '.' + ext + ' sha256 is invalid')
      if (!isInt(entry.bytes) || entry.bytes <= 0 || entry.bytes > OWNER_ONLY_FILE_LIMITS[ext]) fail('clip ' + id + '.' + ext + ' bytes is out of range')
      files[ext] = {sha256: entry.sha256, bytes: entry.bytes}
    }
    out[id] = {durationMs: clip.durationMs, scriptSha256: clip.scriptSha256, files}
  }
  return {manifest, manifestRaw: raw, manifestSha256: sha256(raw),
    ownerApprovalSha256: basis.ownerApprovalSha256, preReleaseSha256: manifest.preReleaseSha256,
    protectedGhlReceiptSha256: manifest.protectedGhlReceiptSha256, authorizationRef: manifest.authorizationRef, clips: out}
}

export type ActualGhlReceiptOptions = {
  manifest: ActualGuideLibrary
  expectedLocationId: string
  expectedFolderId: string
  mediaKeyHex: string
}

/** Strict reader for the real no-schema GHL protected receipt shape. */
export function validateActualGhlReceipt(receiptRaw: Buffer | string, opts: ActualGhlReceiptOptions): any {
  const raw = Buffer.isBuffer(receiptRaw) ? receiptRaw : Buffer.from(receiptRaw, 'utf8')
  let receipt: any
  try { receipt = JSON.parse(raw.toString('utf8')) } catch { fail('protected receipt is not JSON') }
  exact(receipt, ['locationId', 'folderId', 'files', 'mode', 'keyId', 'inventoryMatched'], 'protected receipt')
  if (receipt.mode !== 'protected') fail('protected receipt mode is not protected')
  if (receipt.inventoryMatched !== 13) fail('protected receipt inventoryMatched is not 13')
  if (typeof receipt.locationId !== 'string' || !ID.test(receipt.locationId) || receipt.locationId !== opts.expectedLocationId) fail('protected receipt locationId differs from trusted location')
  if (typeof receipt.folderId !== 'string' || !ID.test(receipt.folderId) || receipt.folderId !== opts.expectedFolderId) fail('protected receipt folderId differs from trusted folder')
  if (typeof opts.mediaKeyHex !== 'string' || !isHex(opts.mediaKeyHex)) fail('media key hex is invalid')
  if (receipt.keyId !== sha256(Buffer.from(opts.mediaKeyHex, 'hex'))) fail('protected receipt keyId does not match the media key')
  const files = receipt.files
  if (!obj(files) || Object.keys(files).sort().join(',') !== OWNER_ONLY_CLIPS.map(id => id + '.mp4').sort().join(',')) {
    fail('protected receipt must cover the exact 13 clip mp4 entries')
  }
  const ids = new Set<string>(), urls = new Set<string>(), names = new Set<string>()
  for (const id of OWNER_ONLY_CLIPS) {
    const name = id + '.mp4'
    const row = exact(files[name], ['name', 'storedSha256', 'storedBytes', 'url', 'fileId', 'sha256', 'bytes'], 'protected row ' + name)
    if (typeof row.name !== 'string' || !/^[A-Za-z0-9_-]{1,256}\.txt$/.test(row.name)) fail(name + ': stored name is not a safe .txt')
    if (!isHex(row.storedSha256)) fail(name + ': storedSha256 is invalid')
    if (!isInt(row.storedBytes) || row.storedBytes <= 0) fail(name + ': storedBytes is invalid')
    if (typeof row.fileId !== 'string' || !ID.test(row.fileId)) fail(name + ': fileId is invalid')
    if (typeof row.url !== 'string' || !row.url.endsWith('.txt')) fail(name + ': url is not a protected .txt')
    if (!isHex(row.sha256)) fail(name + ': sha256 is invalid')
    if (!isInt(row.bytes) || row.bytes <= 0) fail(name + ': bytes is invalid')
    const declared = opts.manifest.clips[id].files.mp4
    if (row.sha256 !== declared.sha256 || row.bytes !== declared.bytes) fail(name + ': receipt sha/bytes differ from manifest mp4')
    if (row.bytes > 4 * 1024 * 1024) fail(name + ': protected receipt is not within the 4 MiB text limit')
    if (row.storedBytes !== actualProtectedStoredBytes(row.bytes)) fail(name + ': storedBytes is not the protected .txt overhead')
    const ghl = GHL_URL.exec(row.url), delivery = DELIVERY_URL.exec(row.url)
    if (!ghl && !delivery) fail(name + ': url is not an allowed GHL protected URL')
    if (ghl && ghl[1] !== receipt.locationId) fail(name + ': url location does not match the receipt location')
    if (delivery && delivery[1] !== row.fileId) fail(name + ': delivery url does not match fileId')
    for (const [set, value, label] of [[ids, row.fileId, 'fileId'], [urls, row.url, 'url'], [names, row.name, 'name']] as const) {
      if (set.has(value)) fail(name + ': duplicate ' + label)
      set.add(value)
    }
  }
  if (sha256(raw) !== opts.manifest.protectedGhlReceiptSha256) fail('protected receipt digest differs from manifest protectedGhlReceiptSha256')
  return receipt
}

export type ActualSignedIndex = {indexRaw: Buffer; indexSha256: string; signingKeySpkiSha256: string; blocks: Record<string, string[]>}

/** Reconstruct the exact commission.py _guide_index bytes from manifest + blocks and verify their signature. */
export function verifyActualSignedIndex(args: {
  manifest: ActualGuideLibrary
  blocks: Record<string, string[]>
  signingReceiptRaw: Buffer | string
  mediaPublicKeyPem: string
  expectedSigningKeySpkiSha256?: string
}): ActualSignedIndex {
  const srRaw = Buffer.isBuffer(args.signingReceiptRaw) ? args.signingReceiptRaw : Buffer.from(args.signingReceiptRaw, 'utf8')
  let sr: any
  try { sr = JSON.parse(srRaw.toString('utf8')) } catch { fail('signing receipt is not JSON') }
  exact(sr, ['ATS_MEDIA_INDEX_SHA256', 'ATS_MEDIA_SIGNATURE'], 'signing receipt')
  if (!isHex(sr.ATS_MEDIA_INDEX_SHA256)) fail('signing receipt index sha is invalid')
  if (typeof sr.ATS_MEDIA_SIGNATURE !== 'string' || !SIGNATURE.test(sr.ATS_MEDIA_SIGNATURE)) fail('signing receipt signature is invalid')

  // commissioning key order: schema, manifest, manifestSha256, blockBytes, blocks
  const index = {schema: 'ats.guide-index.v1', manifest: args.manifest.manifestRaw.toString('utf8'),
    manifestSha256: args.manifest.manifestSha256, blockBytes: OWNER_ONLY_BLOCK_BYTES, blocks: args.blocks}
  const indexRaw = Buffer.from(JSON.stringify(index), 'utf8')
  const indexSha256 = sha256(indexRaw)
  if (indexSha256 !== sr.ATS_MEDIA_INDEX_SHA256) fail('reconstructed guide index sha differs from the signing receipt')
  let key: any
  try { key = createPublicKey(args.mediaPublicKeyPem) } catch { fail('media public key cannot be parsed') }
  if (key.asymmetricKeyType !== 'ed25519') fail('media public key is not Ed25519')
  const spki = sha256(key.export({type: 'spki', format: 'der'}))
  if (args.expectedSigningKeySpkiSha256 && spki !== args.expectedSigningKeySpkiSha256) fail('media public key SPKI digest differs from the pinned signingKeySpkiSha256')
  try {
    if (!verify(null, indexRaw, key, Buffer.from(sr.ATS_MEDIA_SIGNATURE, 'base64'))) fail('signed index signature does not verify')
  } catch { fail('signed index signature does not verify') }
  return {indexRaw, indexSha256, signingKeySpkiSha256: spki, blocks: args.blocks}
}

export type ActualOwnerOnlyArtifactsResult = {
  binding: OwnerOnlyAssetBinding
  manifest: ActualGuideLibrary
  receipt: any
  indexRaw: Buffer
  signingKeySpkiSha256: string
}

/**
 * Read the actual operator package from disk (read-only) and produce the normalized
 * assetBinding for ownerOnlyGate: manifest shape, protected receipt shape, signed
 * index, block hashes and file hashes are all validated here.
 */
export function readActualOwnerOnlyArtifacts(input: {
  libraryDir: string
  protectedReceiptPath: string
  signingReceiptPath: string
  mediaPublicKeyPath: string
  ownerApprovalPath?: string
  expectedLocationId: string
  expectedFolderId: string
  mediaKeyHex: string
  expectedSigningKeySpkiSha256?: string
  expectedOwnerApprovalSha256?: string
  preReleasePath?: string
  storedObjectsDir?: string
}): ActualOwnerOnlyArtifactsResult {
  const manifestRaw = readFileSync(join(input.libraryDir, 'manifest.json'))
  const manifest = validateActualGuideLibrary(manifestRaw)
  const receiptRaw = readFileSync(input.protectedReceiptPath)
  const receipt = validateActualGhlReceipt(receiptRaw, {manifest, expectedLocationId: input.expectedLocationId,
    expectedFolderId: input.expectedFolderId, mediaKeyHex: input.mediaKeyHex})

  if (input.storedObjectsDir) {
    for (const id of OWNER_ONLY_CLIPS) {
      const row = receipt.files[id + '.mp4']
      const data = readFileSync(join(input.storedObjectsDir, row.name))
      if (data.length !== row.storedBytes || sha256(data) !== row.storedSha256) fail('stored object ' + row.name + ' differs from the receipt stored digest/size')
    }
  }
  if (input.preReleasePath && sha256(readFileSync(input.preReleasePath)) !== manifest.preReleaseSha256) fail('pre-release file digest differs from manifest preReleaseSha256')

  const blocks: Record<string, string[]> = {}
  for (const id of OWNER_ONLY_CLIPS) {
    for (const ext of OWNER_ONLY_FILE_EXTENSIONS) {
      const declared = manifest.clips[id].files[ext]
      const data = readFileSync(join(input.libraryDir, id + '.' + ext))
      if (data.length !== declared.bytes || sha256(data) !== declared.sha256) fail('library file ' + id + '.' + ext + ' differs from manifest')
      if (ext !== 'txt') blocks[id + '.' + ext] = ownerOnlyBlocksFor(data)
    }
  }
  const mediaPublicKeyPem = readFileSync(input.mediaPublicKeyPath, 'utf8')
  const signingReceiptRaw = readFileSync(input.signingReceiptPath)
  const idx = verifyActualSignedIndex({manifest, blocks, signingReceiptRaw, mediaPublicKeyPem,
    expectedSigningKeySpkiSha256: input.expectedSigningKeySpkiSha256})

  if (input.ownerApprovalPath) {
    const ownerRaw = readFileSync(input.ownerApprovalPath)
    if (sha256(ownerRaw) !== manifest.ownerApprovalSha256) fail('owner approval raw digest differs from manifest approvalBasis.ownerApprovalSha256')
    let owner: any
    try { owner = JSON.parse(ownerRaw.toString('utf8')) } catch { fail('owner approval is not JSON') }
    if (owner.schema !== 'ats.guide-owner-approval.v1' || owner.decision !== 'approved') fail('owner approval is not an approved ats.guide-owner-approval.v1 record')
    if (input.expectedOwnerApprovalSha256 && manifest.ownerApprovalSha256 !== input.expectedOwnerApprovalSha256) fail('owner approval digest differs from the pinned expected digest')
  }

  const binding = {
    assetSetSha256: '',
    blockBytes: OWNER_ONLY_BLOCK_BYTES,
    blocks,
    clips: manifest.clips,
    manifestSha256: manifest.manifestSha256,
    indexSha256: idx.indexSha256,
    signingKeySpkiSha256: idx.signingKeySpkiSha256,
    preReleaseSha256: manifest.preReleaseSha256,
    protectedGhlReceiptSha256: manifest.protectedGhlReceiptSha256,
  } as OwnerOnlyAssetBinding
  binding.assetSetSha256 = ownerOnlyAssetSetDigest(binding)
  return {binding, manifest, receipt, indexRaw: idx.indexRaw, signingKeySpkiSha256: idx.signingKeySpkiSha256}
}

/** Derive the 15-field owner-only scope from the actual fixture/operator context (test helper use). */
export function actualScopeFromContext(scope: any): any {
  return {...scope}
}