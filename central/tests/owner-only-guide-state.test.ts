/**
 * The guide state builder, run as the operator runs it. Offline: invented videos,
 * keys made here, the real central schema in PGlite instead of a server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import interview from '../src/components/ad-to-text/interview.json';

const central = fileURLToPath(new URL('..', import.meta.url));
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const scripts = [...(interview as any).steps, ...(interview as any).alternateDestination] as Array<{id: string; script: string}>;
const BLOCK = 262144;

function keys() {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  return {privateKey, privatePem: privateKey.export({type: 'pkcs8', format: 'pem'}) as string,
    publicPem: publicKey.export({type: 'spki', format: 'pem'}) as string};
}

// Stands in for the database server (real SQL, real schema) and for the two faults.
const PRELOAD = `
import {PGlite} from '@electric-sql/pglite'
import {readFileSync} from 'node:fs'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import pg from 'pg'
const f = JSON.parse(readFileSync(process.env.GS1_FIXTURE, 'utf8'))
const lite = new PGlite()
await lite.exec(readFileSync(f.schema, 'utf8'))
const r = f.row
await lite.query('INSERT INTO installations (id,scope,business,owner_hash,release_hash,media_hash,key_box,key_hash,epoch,active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
  [r.id, r.scope, 'Synthetic', r.owner_hash, r.release_hash, '', 'box', 'k', r.epoch, r.active])
// PGlite shares this process clock, so a disagreeing database clock is set on the answer.
if (!f.realDatabase) pg.Pool.prototype.query = async function (text, params) {
  const out = await lite.query(text, params)
  for (const row of out.rows) if ('db_now' in row) row.db_now = Number(row.db_now) + (f.databaseClockOffset ?? 0)
  return out
}
if (f.killBeforeRename) { fs.renameSync = () => process.kill(process.pid, 'SIGKILL'); syncBuiltinESMExports() }
`;

type Change = {
  files?: (dir: string) => void
  row?: Record<string, unknown>
  fixture?: Record<string, unknown>
  args?: Record<string, string | null>
  dryRun?: boolean
  env?: Record<string, string>
};

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'gs1-'));
  const path = (name: string) => join(dir, name);
  const put = (name: string, data: string | Uint8Array) => { writeFileSync(path(name), data, {mode: 0o600}); return path(name); };
  const release = keys(), media = keys(), operator = keys(), mediaKeyHex = 'e'.repeat(64);
  mkdirSync(path('library'));

  const approval = JSON.stringify({schema: 'ats.guide-owner-approval.v1', decision: 'approved'});
  const authorizationRef = 'owner-review:sha256:' + sha(approval);
  const clips: Record<string, any> = {}, blocks: Record<string, string[]> = {}, stored: Record<string, any> = {};
  for (const {id, script} of scripts) {
    const files: Record<string, {sha256: string; bytes: number}> = {};
    for (const ext of ['mp4', 'jpg', 'vtt', 'txt']) {
      const data = Buffer.from(ext === 'txt' ? script + '\n' : 'invented ' + id + '.' + ext);
      put('library/' + id + '.' + ext, data);
      files[ext] = {sha256: sha(data), bytes: data.length};
      if (ext !== 'txt') blocks[id + '.' + ext] = [sha(data)];
    }
    clips[id] = {state: 'approved', scriptSha256: sha(script), durationMs: 1000,
      reviewRef: authorizationRef + '#' + id, authorizationRef, files};
    const {bytes} = files.mp4;
    stored[id + '.mp4'] = {name: id + '.txt', storedSha256: sha(id), storedBytes: Math.ceil((bytes + 28) / 3) * 4,
      url: 'https://assets.cdn.filesafe.space/synthetic_location/media/' + id + '.txt', fileId: 'file-' + id,
      sha256: files.mp4.sha256, bytes};
  }
  const receipt = JSON.stringify({locationId: 'synthetic_location', folderId: 'folder', files: stored,
    mode: 'protected', keyId: sha(Buffer.from(mediaKeyHex, 'hex')), inventoryMatched: 13});
  const manifest = JSON.stringify({schema: 'ad-to-text.guide-library.v1', scriptRevision: 'r2', version: 'v1',
    language: 'en', presenterRevision: 'p1', model: 'happywan/video', state: 'approved', clips,
    approvalBasis: {kind: 'direct-owner-review-and-authorization', scope: 'guides', ownerApprovalSha256: sha(approval)},
    authorizationRef, preReleaseSha256: 'a'.repeat(64), protectedGhlReceiptSha256: sha(receipt)});
  put('library/manifest.json', manifest);
  const index = Buffer.from(JSON.stringify({schema: 'ats.guide-index.v1', manifest,
    manifestSha256: sha(manifest), blockBytes: BLOCK, blocks}));
  const pins = {ATS_MEDIA_INDEX_SHA256: sha(index), ATS_MEDIA_SIGNATURE: sign(null, index, media.privateKey).toString('base64')};

  const profile = {installationId: 'inst-synthetic', tenantId: 'tenant', companyId: 'company', workspaceId: 'workspace',
    locationId: 'synthetic_location', permissionRevision: 'rev-1', commandOrigin: 'https://cc.example',
    ownerSubject: 'owner@example', ownerChatId: '1000', enabled: true, pilotOnly: true};
  const locations = JSON.stringify([profile]);
  const releaseRaw = JSON.stringify({schema: 'ats.release.v1', channel: 'pilot', guideHash: '',
    centralOrigin: 'https://central.example', profileHash: sha(locations)});
  put('packet.json', JSON.stringify({AD_TO_TEXT_RELEASE: releaseRaw, AD_TO_TEXT_LOCATIONS: locations,
    AD_TO_TEXT_RELEASE_SIGNATURE: sign(null, Buffer.from(releaseRaw), release.privateKey).toString('base64'),
    AD_TO_TEXT_SERVICE_KEYS: 'CANARY-SERVICE-KEY'}));

  const args: Record<string, string> = {
    packet: path('packet.json'), 'release-public-key': put('release.pem', release.publicPem),
    library: path('library'), 'protected-receipt': put('protected.json', receipt),
    'signing-receipt': put('signing.json', JSON.stringify(pins)), 'media-public-key': put('media.pem', media.publicPem),
    'owner-approval': put('approval.json', approval), 'media-key-file': put('media.key', mediaKeyHex),
    'operator-public-key': put('operator.pub', operator.publicPem),
    'operator-private-key': put('operator.key', operator.privatePem), out: path('state.json')};
  const row = {id: profile.installationId, epoch: 3, active: true, owner_hash: sha(profile.ownerSubject),
    release_hash: sha(releaseRaw), scope: {installationId: profile.installationId, tenantId: 'tenant',
      companyId: 'company', workspaceId: 'workspace', locationId: 'synthetic_location',
      permissionRevision: 'rev-1', origin: 'https://cc.example'}};
  const env = {...pins, ATS_MEDIA_MANIFEST_SHA256: sha(manifest), ATS_MEDIA_PUBLIC_KEY: media.publicPem,
    DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none'};

  function run(change: Change = {}) {
    change.files?.(dir);
    put('fixture.json', JSON.stringify({schema: join(central, 'schema.sql'), row: {...row, ...change.row}, ...change.fixture}));
    // Written inside central so its imports resolve.
    const preload = join(central, '.gs1-preload-' + process.pid + '.mjs');
    writeFileSync(preload, PRELOAD);
    const argv = Object.entries({...args, ...change.args}).filter(([, v]) => v !== null).flatMap(([k, v]) => ['--' + k, v as string]);
    try {
      return spawnSync(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(preload).href,
        'tools/owner-only-guide-state.ts', ...argv, ...(change.dryRun ? ['--dry-run'] : [])],
        {cwd: central, encoding: 'utf8', env: {PATH: process.env.PATH, ...env, ...change.env, GS1_FIXTURE: path('fixture.json')}});
    } finally { rmSync(preload, {force: true}); }
  }
  return {dir, path, args, run, done: () => rmSync(dir, {recursive: true, force: true})};
}

function refused(change: Change, why: RegExp) {
  const w = world();
  try {
    const result = w.run(change);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, why);
    assert.equal(existsSync(w.path('state.json')), false);
    assert.doesNotMatch(result.stdout + result.stderr, /CANARY|PRIVATE KEY|eeeeeeee/);
  } finally { w.done(); }
}

test('right release: a state the store operator and the observation issuer both accept', () => {
  const w = world();
  try {
    const result = w.run();
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.servedFiles, 39);
    assert.equal(summary.installationEpoch, 3);
    assert.doesNotMatch(result.stdout, /CANARY|PRIVATE KEY|eeeeeeee/);
    // The next step for real: the Python store operator's offline check, without --apply.
    const next = spawnSync('python3', ['-B', 'tools/owner_only_pilot_store_operator.py', 'rotate',
      '--state-file', w.args.out, '--operator-public-key', w.args['operator-public-key']], {cwd: central, encoding: 'utf8'});
    assert.equal(next.status, 0, next.stdout + next.stderr);
    assert.equal(JSON.parse(next.stdout).stateSha256, summary.stateSha256);
    const state = JSON.parse(readFileSync(w.args.out, 'utf8'));
    assert.match(state.authorization.issuanceId, /^[0-9a-f]{64}$/);
    const again = w.run();
    assert.match(again.stderr, /never overwritten/);
  } finally { w.done(); }
});

test('dry run shows what it would sign, never opens the private key, writes nothing', () => {
  const w = world();
  try {
    const result = w.run({dryRun: true, args: {'operator-private-key': w.path('absent.key'), out: null}});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).wouldSign.clips, 13);
    assert.equal(existsSync(w.path('state.json')), false);
  } finally { w.done(); }
});

test('another release is refused', () => {
  refused({row: {release_hash: 'f'.repeat(64)}}, /another release/);
  refused({args: {'release-public-key': null}}, /release-public-key is required/);
  refused({files: dir => writeFileSync(join(dir, 'release.pem'), keys().publicPem)}, /release signature/);
  refused({row: {active: false}}, /inactive/);
});

test('one missing video of 13 is refused', () => {
  refused({files: dir => unlinkSync(join(dir, 'library/sale.mp4'))}, /ENOENT.*sale\.mp4/);
});

test('a changed video is refused', () => {
  refused({files: dir => writeFileSync(join(dir, 'library/voice.mp4'), 'invented voice.mp4!')}, /voice\.mp4 differs/);
});

test('a clock that disagrees with the database is refused', () => {
  refused({fixture: {databaseClockOffset: 3600}}, /clock/);
});

test('the wrong operator key is refused', () => {
  refused({files: dir => writeFileSync(join(dir, 'operator.key'), keys().privatePem)}, /does not match/);
});

test('killed before the final rename: no state file, and the next run succeeds', () => {
  const w = world();
  try {
    const killed = w.run({fixture: {killBeforeRename: true}});
    assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    assert.equal(existsSync(w.args.out), false);
    const result = w.run();
    assert.equal(result.status, 0, result.stderr);
  } finally { w.done(); }
});

test('a database address that fails never shows its password', () => {
  const addresses = [
    '"postgres://nobody:CANARYPASSWORD@host.invalid/db"', // still in quotes
    'postgres://nobody:CANARY#PASSWORD@host.invalid/db', // unencoded #
    'postgres://nobody:CANARYPASSWORD@[host.invalid/db', // bad host
    'postgres://nobody:CANARY%zzPASSWORD@host.invalid/db', // parses, then the driver rejects it
    'postgres://nobody:CANARYPASSWORD@host.invalid/db', // parses, host does not resolve
  ];
  for (const DATABASE_URL of addresses) {
    const w = world();
    try {
      // An early refusal that never needed the database, then a run that reaches the database call.
      for (const [change, why] of [[{args: {packet: null}}, /--packet is required/], [{}, /^Refused: /m]] as const) {
        const result = w.run({...change, env: {DATABASE_URL}, fixture: {realDatabase: true}});
        const shown = result.stdout + result.stderr;
        assert.equal(result.status, 1, shown);
        assert.match(result.stderr, why);
        assert.doesNotMatch(shown, /CANARY|PASSWORD/, DATABASE_URL);
      }
    } finally { w.done(); }
  }
});

test('a key or address typed where a path goes is not echoed', () => {
  refused({args: {'media-key-file': 'e'.repeat(64)}}, /cannot read --media-key-file/);
  refused({args: {'operator-private-key': 'CANARY PRIVATE KEY'}}, /cannot read --operator-private-key/);
  refused({args: {packet: 'postgres://nobody:CANARYPASSWORD@host.invalid/db'}}, /cannot read --packet/);
  refused({args: {library: 'CANARY'}}, /cannot use manifest\.json/);
});
