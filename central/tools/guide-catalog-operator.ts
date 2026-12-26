/**
 * Scoped operator runner for the private guide catalog: one approved signed
 * guide-library row (guide_libraries) plus its 26 poster/caption sidecar rows
 * (guide_sidecars: 13 jpg + 13 vtt).
 *
 * The ONLY write path is the existing tools/publish-media.ts `register-ghl`
 * command (one transaction; exact retry only). This runner adds:
 *   - a scope readback restricted to (location_id, index_hash) derived from the
 *     signed pins, never a global query and never any delete/update;
 *   - state classification: absent | complete | partial | conflict;
 *   - an explicit --apply gate and a write only when the scope is absent;
 *   - refusal (no write) for any partial or conflicting existing state;
 *   - post-registration readback that fails unless exactly 1 + 26 rows match.
 *
 * It does not change the stock guideHash rule, installation media_hash, the
 * general QC policy, or the schema. No credential, URL or file id is printed.
 * Run from central with:
 *   node --import tsx tools/guide-catalog-operator.ts status  <library> <signing-receipt> <ghl-receipt>
 *   node --import tsx tools/guide-catalog-operator.ts register <library> <signing-receipt> <ghl-receipt> --apply
 * Same environment pins as tools/publish-media.ts (ATS_MEDIA_BACKEND=ghl,
 * ATS_MEDIA_MANIFEST_SHA256, ATS_MEDIA_INDEX_SHA256, ATS_MEDIA_SIGNATURE,
 * ATS_MEDIA_PUBLIC_KEY, ATS_GHL_MEDIA_LOCATION_ID, ATS_GHL_MEDIA_KEY,
 * DATABASE_URL and optional ATS_DATABASE_CA).
 */
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  blockBytes, digest, formats, ghlLocation, ghlReceipt, manifestLimit,
  mediaEnv, releasePin, reviewedAssets, verifyIndex,
} from '../src/lib/media';

export type CatalogCommand = 'status' | 'register';
export type Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> };
export type CatalogStateKind = 'absent' | 'complete' | 'partial' | 'conflict';
export type CatalogState = {
  kind: CatalogStateKind;
  libraryRows: number;
  sidecarRows: number;
  missingSidecars: string[];
  unexpectedSidecars: string[];
  problems: string[];
};
export type CatalogInputPaths = {
  libraryRoot: string;
  signingReceiptPath: string;
  ghlReceiptPath: string;
};
export type ExpectedCatalog = {
  locationId: string;
  indexHash: string;
  manifestSha256: string;
  indexBytes: Buffer;
  sidecars: Array<{ name: string; sha256: string; bytes: number }>;
  receipt: unknown;
  libraryRoot: string;
  signingReceiptPath: string;
  ghlReceiptPath: string;
};
export type RegisterResult = { status: number | null; stdout?: string; stderr?: string };
export type OperatorAction = 'status' | 'none' | 'would-register' | 'registered' | 'blocked' | 'register-failed' | 'readback-missing';
export type OperatorResult = {
  schema: 'ats.guide-catalog-operator.v1';
  command: CatalogCommand;
  ok: boolean;
  action: OperatorAction;
  scope: { locationId: string; indexHash: string };
  stateBefore: CatalogStateKind;
  stateAfter: CatalogStateKind | null;
  expected: { libraryRows: 1; sidecarRows: 26 };
  observed: { libraryRows: number; sidecarRows: number };
  problems: string[];
};
export type OperatorOptions = {
  command: CatalogCommand;
  apply?: boolean;
  input: CatalogInputPaths;
  db: Queryable;
  register?: (input: CatalogInputPaths) => Promise<RegisterResult>;
  expectLocationId?: string;
  expectIndexHash?: string;
};

function need(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function readInput(path: string, limit: number): Buffer {
  need(isAbsolute(path), 'path must be absolute: ' + path);
  const info = statSync(path);
  need(info.isFile() && info.size > 0 && info.size <= limit, 'input is missing, not a file, or too large: ' + path);
  const bytes = readFileSync(path);
  need(bytes.length === info.size, 'input changed while reading: ' + path);
  return bytes;
}

/** Rebuild the signed index from the approved library and verify the complete
 * signed-input chain exactly as publish-media.ts verify does. No DB access. */
export function buildExpectedCatalog(input: CatalogInputPaths): ExpectedCatalog {
  need(mediaEnv('ATS_MEDIA_BACKEND') === 'ghl', 'ATS_MEDIA_BACKEND must be ghl for the private guide catalog');
  const pin = releasePin();
  const locationId = ghlLocation();
  const manifestRaw = readInput(join(input.libraryRoot, 'manifest.json'), manifestLimit);
  need(digest(manifestRaw) === pin.manifestHash, 'manifest.json does not match ATS_MEDIA_MANIFEST_SHA256');
  const manifestText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(manifestRaw);
  const manifest = JSON.parse(manifestText) as Record<string, any>;
  const assets = reviewedAssets(manifestText);
  const blocks: Record<string, string[]> = {};
  for (const asset of assets) {
    const bytes = readInput(join(input.libraryRoot, asset.name), formats[asset.format].limit);
    need(bytes.length === asset.bytes && digest(bytes) === asset.sha256,
      asset.name + ' differs from the signed manifest');
    const hashes: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += blockBytes) {
      hashes.push(digest(bytes.subarray(offset, offset + blockBytes)));
    }
    blocks[asset.name] = hashes;
  }
  const indexBytes = Buffer.from(JSON.stringify({
    schema: 'ats.guide-index.v1', manifest: manifestText, manifestSha256: pin.manifestHash,
    blockBytes, blocks,
  }));
  need(digest(indexBytes) === pin.hash, 'reconstructed guide index does not match ATS_MEDIA_INDEX_SHA256');
  const library = verifyIndex(indexBytes, pin);

  const signingRaw = readInput(input.signingReceiptPath, 4096);
  let signing: any;
  try { signing = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(signingRaw)); } catch { signing = null; }
  need(signing && Object.keys(signing).sort().join(',') === 'ATS_MEDIA_INDEX_SHA256,ATS_MEDIA_SIGNATURE',
    'signing receipt must contain exactly ATS_MEDIA_INDEX_SHA256 and ATS_MEDIA_SIGNATURE');
  need(signing.ATS_MEDIA_INDEX_SHA256 === pin.hash && signing.ATS_MEDIA_SIGNATURE === pin.signature,
    'signing receipt does not match the configured release pins');

  const ghlRaw = readInput(input.ghlReceiptPath, 256 * 1024);
  need(manifest.protectedGhlReceiptSha256 === digest(ghlRaw),
    'protected GHL receipt does not match manifest.protectedGhlReceiptSha256');
  need(typeof manifest.preReleaseSha256 === 'string' && /^[a-f0-9]{64}$/.test(manifest.preReleaseSha256),
    'manifest.preReleaseSha256 is missing or invalid');
  let staged: any;
  try { staged = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(ghlRaw)); } catch { staged = null; }
  // GUARD4: a verified finalized publisher receipt has no `pending` field
  // (the real protected.json omits it). Accept pending ABSENT or explicit false;
  // anything else is a pending/malformed upload and is refused.
  need(staged && (staged.pending === undefined || staged.pending === false) && staged.inventoryMatched === 13,
    'protected GHL inventory is missing, pending, or incomplete');
  need(staged.mode === 'protected', 'protected GHL receipt must be mode protected');
  const key = mediaEnv('ATS_GHL_MEDIA_KEY');
  need(/^[a-f0-9]{64}$/.test(key) && digest(Buffer.from(key, 'hex')) === staged.keyId,
    'protected media key does not match the receipt keyId');
  const receipt = ghlReceipt(staged, locationId, library);
  const uploads = Object.values(receipt.files) as Array<{ url: string; bytes: number }>;
  need(uploads.every(f => f.url.endsWith('.txt') && f.bytes <= 4 * 1024 * 1024),
    'protected GHL uploads are not the expected encrypted records');
  const sidecars = [...library.values()].filter(a => a.format !== 'mp4')
    .map(a => ({ name: a.name, sha256: a.sha256, bytes: a.bytes }));
  need(sidecars.length === 26, 'the signed library must carry exactly 26 sidecars');
  return { locationId, indexHash: pin.hash, manifestSha256: pin.manifestHash, indexBytes,
    sidecars, receipt, libraryRoot: input.libraryRoot,
    signingReceiptPath: input.signingReceiptPath, ghlReceiptPath: input.ghlReceiptPath };
}

const LIBRARY_SELECT = 'SELECT index_bytes, receipt FROM guide_libraries WHERE location_id=$1 AND index_hash=$2';
const SIDECAR_SELECT = 'SELECT name, content FROM guide_sidecars WHERE location_id=$1 AND index_hash=$2 ORDER BY name';

/** Read only this (location_id, index_hash) scope and classify it. No writes. */
export async function readCatalogState(db: Queryable, expected: ExpectedCatalog): Promise<CatalogState> {
  const lib = await db.query(LIBRARY_SELECT, [expected.locationId, expected.indexHash]);
  const sc = await db.query(SIDECAR_SELECT, [expected.locationId, expected.indexHash]);
  const libRows = lib.rows as Array<{ index_bytes: Buffer | Uint8Array; receipt: unknown }>;
  const scRows = sc.rows as Array<{ name: string; content: Buffer | Uint8Array }>;
  const problems: string[] = [];
  const missingSidecars: string[] = [];
  const unexpectedSidecars: string[] = [];
  if (libRows.length === 0) {
    if (scRows.length === 0) {
      return { kind: 'absent', libraryRows: 0, sidecarRows: 0, missingSidecars, unexpectedSidecars, problems };
    }
    problems.push('guide_sidecars rows exist without a guide_libraries row for this scope');
    return { kind: 'conflict', libraryRows: 0, sidecarRows: scRows.length, missingSidecars, unexpectedSidecars, problems };
  }
  if (libRows.length !== 1) {
    problems.push('expected exactly one guide_libraries row for this scope, got ' + libRows.length);
    return { kind: 'conflict', libraryRows: libRows.length, sidecarRows: scRows.length, missingSidecars, unexpectedSidecars, problems };
  }
  const row = libRows[0];
  const indexBytes = Buffer.from(row.index_bytes);
  if (digest(indexBytes) !== expected.indexHash) problems.push('guide_libraries.index_bytes does not match index_hash');
  else if (!indexBytes.equals(expected.indexBytes)) problems.push('guide_libraries.index_bytes differ from the signed index');
  try { verifyIndex(indexBytes, releasePin()); } catch { problems.push('stored guide index does not verify against the signed release pin'); }
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(row.receipt)), JSON.parse(JSON.stringify(expected.receipt)))) {
    problems.push('guide_libraries.receipt differs from the protected receipt for this signed library');
  }
  const actual = new Map<string, Buffer>();
  for (const entry of scRows) actual.set(entry.name, Buffer.from(entry.content));
  const expectedNames = new Set(expected.sidecars.map(s => s.name));
  for (const sidecar of expected.sidecars) {
    const content = actual.get(sidecar.name);
    if (!content) { missingSidecars.push(sidecar.name); continue; }
    if (content.length !== sidecar.bytes || digest(content) !== sidecar.sha256) {
      problems.push('guide_sidecars content differs for ' + sidecar.name);
    }
  }
  for (const name of actual.keys()) {
    if (!expectedNames.has(name)) unexpectedSidecars.push(name);
  }
  if (unexpectedSidecars.length) problems.push('unexpected guide_sidecars rows for this scope: ' + unexpectedSidecars.join(', '));
  const kind: CatalogStateKind = problems.length ? 'conflict' : missingSidecars.length ? 'partial' : 'complete';
  return { kind, libraryRows: libRows.length, sidecarRows: scRows.length, missingSidecars, unexpectedSidecars, problems };
}

/** The existing operator write command: tools/publish-media.ts register-ghl. */
export function spawnPublishMediaRegister(input: CatalogInputPaths): Promise<RegisterResult> {
  return new Promise(resolve => {
    const central = fileURLToPath(new URL('..', import.meta.url));
    const child = spawn(process.execPath,
      ['--import', 'tsx', 'tools/publish-media.ts', 'register-ghl', input.libraryRoot, input.ghlReceiptPath],
      { cwd: central, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const add = (current: string, chunk: Buffer) => (current + chunk.toString('utf8')).slice(-4000);
    child.stdout?.on('data', (chunk: Buffer) => { stdout = add(stdout, chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = add(stderr, chunk); });
    const timer = setTimeout(() => { child.kill('SIGTERM'); }, 180000);
    child.on('error', () => { clearTimeout(timer); resolve({ status: null, stderr: 'could not start publish-media register-ghl' }); });
    child.on('close', (code: number | null) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

/** Run a scoped catalog status read or the gated registration + readback. */
export async function runGuideCatalogOperator(options: OperatorOptions): Promise<OperatorResult> {
  const expected = buildExpectedCatalog(options.input);
  if (options.expectLocationId !== undefined) {
    need(options.expectLocationId === expected.locationId, 'scope mismatch: --expect-location does not match the signed inputs');
  }
  if (options.expectIndexHash !== undefined) {
    need(options.expectIndexHash === expected.indexHash, 'scope mismatch: --expect-index does not match the signed inputs');
  }
  const base = {
    schema: 'ats.guide-catalog-operator.v1' as const,
    command: options.command,
    scope: { locationId: expected.locationId, indexHash: expected.indexHash },
    expected: { libraryRows: 1 as const, sidecarRows: 26 as const },
  };
  const before = await readCatalogState(options.db, expected);
  const observedOf = (state: CatalogState) => ({ libraryRows: state.libraryRows, sidecarRows: state.sidecarRows });
  if (options.command === 'status') {
    return { ...base, ok: before.kind === 'absent' || before.kind === 'complete', action: 'status',
      stateBefore: before.kind, stateAfter: null, observed: observedOf(before), problems: before.problems };
  }
  if (before.kind === 'complete') {
    return { ...base, ok: true, action: 'none', stateBefore: 'complete', stateAfter: 'complete',
      observed: observedOf(before), problems: before.problems };
  }
  if (before.kind !== 'absent') {
    return { ...base, ok: false, action: 'blocked', stateBefore: before.kind, stateAfter: before.kind,
      observed: observedOf(before), problems: before.problems };
  }
  if (!options.apply) {
    return { ...base, ok: true, action: 'would-register', stateBefore: 'absent', stateAfter: null,
      observed: observedOf(before), problems: before.problems };
  }
  let result: RegisterResult;
  try { result = await (options.register ?? spawnPublishMediaRegister)(options.input); }
  catch {
    return { ...base, ok: false, action: 'register-failed', stateBefore: 'absent', stateAfter: null,
      observed: observedOf(before), problems: ['could not run publish-media register-ghl'] };
  }
  const after = await readCatalogState(options.db, expected);
  if (result.status !== 0) {
    return { ...base, ok: false, action: 'register-failed', stateBefore: 'absent', stateAfter: after.kind,
      observed: observedOf(after),
      problems: ['publish-media register-ghl exited with status ' + String(result.status)] };
  }
  if (after.kind === 'complete') {
    return { ...base, ok: true, action: 'registered', stateBefore: 'absent', stateAfter: 'complete',
      observed: observedOf(after), problems: after.problems };
  }
  return { ...base, ok: false, action: 'readback-missing', stateBefore: 'absent', stateAfter: after.kind,
    observed: observedOf(after),
    problems: after.problems.length ? after.problems : ['catalog readback is not complete after register-ghl: ' + after.kind] };
}

function usage(): string {
  return [
    'usage:',
    '  node --import tsx tools/guide-catalog-operator.ts status  <library> <signing-receipt> <ghl-receipt>',
    '  node --import tsx tools/guide-catalog-operator.ts register <library> <signing-receipt> <ghl-receipt> --apply',
    'options: --apply  --expect-location <id>  --expect-index <64hex>',
  ].join('\n');
}

export type ParsedArgs = { command: CatalogCommand; input: CatalogInputPaths; apply: boolean; expectLocationId?: string; expectIndexHash?: string; };

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  let apply = false, expectLocationId: string | undefined, expectIndexHash: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--expect-location') expectLocationId = argv[++i];
    else if (arg === '--expect-index') expectIndexHash = argv[++i];
    else if (arg.startsWith('--')) throw new Error('unknown option: ' + arg);
    else positional.push(arg);
  }
  const command = positional.shift();
  need(command === 'status' || command === 'register', 'command must be status or register');
  need(positional.length === 3, 'expected <library> <signing-receipt> <ghl-receipt>');
  const [libraryRoot, signingReceiptPath, ghlReceiptPath] = positional;
  return { command: command as CatalogCommand, input: { libraryRoot, signingReceiptPath, ghlReceiptPath },
    apply, expectLocationId, expectIndexHash };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.length === 0) { console.log(usage()); return 0; }
  let parsed: ParsedArgs;
  try { parsed = parseArgs(argv); } catch (error) {
    console.error(String((error as Error).message || error));
    console.error(usage());
    return 2;
  }
  try {
    need(process.env.DATABASE_URL, 'DATABASE_URL is required for the catalog readback');
    const { db } = await import('../src/lib/core');
    const pool = db();
    try {
      const result = await runGuideCatalogOperator({ ...parsed, db: pool as unknown as Queryable });
      console.log(JSON.stringify(result));
      return result.ok ? 0 : 1;
    } finally {
      await pool.end().catch(() => {});
    }
  } catch (error) {
    console.log(JSON.stringify({ schema: 'ats.guide-catalog-operator.v1', ok: false,
      error: String((error as Error).message || error).slice(0, 400) }));
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then(code => { process.exitCode = code; });
}
