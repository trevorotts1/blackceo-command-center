/**
 * Synthetic, disposable-PGlite tests for tools/guide-catalog-operator.ts
 * (scoped readback / absent-only registration via publish-media register-ghl).
 *
 * No live DB, no network, no provider call: a signed synthetic library and a
 * temporary PGlite database built from the real central/schema.sql only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCK_BYTES, GHL_MEDIA_KEY, LOCATION, buildSyntheticGuide, sha } from './guide-fixture';
import {
  buildExpectedCatalog, readCatalogState, runGuideCatalogOperator,
  type ExpectedCatalog, type Queryable,
} from '../tools/guide-catalog-operator';

const CENTRAL = fileURLToPath(new URL('..', import.meta.url));

type Fixture = {
  input: { libraryRoot: string; signingReceiptPath: string; ghlReceiptPath: string };
  expected: ExpectedCatalog;
  sidecarBytes: Map<string, Buffer>;
  dir: string;
};

function makeFixture(pending?: boolean): Fixture {
  const base = buildSyntheticGuide({ protected: true });
  const manifestObj = JSON.parse(base.manifest);
  const keyId = sha(Buffer.from(GHL_MEDIA_KEY, 'hex'));
  // GUARD4: the real finalized protected.json has NO `pending` field. The main
  // fixture mirrors that; pending=false / pending=true variants exercise the guard.
  const staged: any = { locationId: LOCATION, folderId: 'folder_synthetic', mode: 'protected',
    keyId, inventoryMatched: 13, files: {} };
  if (pending !== undefined) staged.pending = pending;
  for (const clip of base.clips) {
    const bytes = base.assetBytes.get(clip.id + '.mp4')!;
    staged.files[clip.id + '.mp4'] = { fileId: 'file_' + clip.id,
      url: 'https://assets.cdn.filesafe.space/' + LOCATION + '/media/' + clip.id + '.txt',
      bytes: bytes.length, sha256: sha(bytes) };
  }
  const stagedBytes = Buffer.from(JSON.stringify(staged));
  manifestObj.protectedGhlReceiptSha256 = sha(stagedBytes);
  manifestObj.preReleaseSha256 = 'b'.repeat(64);
  const manifest = JSON.stringify(manifestObj);
  const indexBytes = Buffer.from(JSON.stringify({ schema: 'ats.guide-index.v1', manifest,
    manifestSha256: sha(manifest), blockBytes: BLOCK_BYTES, blocks: base.blocks }));
  const signature = sign(null, indexBytes, createPrivateKey(base.privateKeyPem)).toString('base64');
  const dir = mkdtempSync(join(tmpdir(), 'guide-catalog-operator-'));
  writeFileSync(join(dir, 'manifest.json'), manifest);
  for (const [name, bytes] of base.assetBytes) writeFileSync(join(dir, name), bytes);
  for (const clip of base.clips) writeFileSync(join(dir, clip.id + '.txt'), clip.script + '\n');
  const signingReceiptPath = join(dir, 'signing-receipt.json');
  writeFileSync(signingReceiptPath, JSON.stringify({
    ATS_MEDIA_INDEX_SHA256: sha(indexBytes), ATS_MEDIA_SIGNATURE: signature }));
  const ghlReceiptPath = join(dir, 'protected.json');
  writeFileSync(ghlReceiptPath, stagedBytes);
  Object.assign(process.env, {
    ATS_MEDIA_BACKEND: 'ghl', ATS_GHL_MEDIA_LOCATION_ID: LOCATION, ATS_GHL_MEDIA_KEY: GHL_MEDIA_KEY,
    ATS_MEDIA_INDEX_SHA256: sha(indexBytes), ATS_MEDIA_SIGNATURE: signature,
    ATS_MEDIA_PUBLIC_KEY: base.publicKeyPem, ATS_MEDIA_MANIFEST_SHA256: sha(manifest),
  });
  const input = { libraryRoot: dir, signingReceiptPath, ghlReceiptPath };
  const expected: any = pending === true ? null : buildExpectedCatalog(input);
  const sidecarBytes = new Map<string, Buffer>();
  if (expected) for (const s of expected.sidecars) sidecarBytes.set(s.name, base.assetBytes.get(s.name)!);
  return { input, expected: expected as ExpectedCatalog, sidecarBytes, dir };
}

const fixture = makeFixture();

async function openDb(t: any): Promise<any | null> {
  let mod: any = null;
  try { mod = await import('@electric-sql/pglite'); } catch { mod = null; }
  if (!mod?.PGlite) { t.skip('PGlite unavailable; SQL-backed catalog fixture skipped'); return null; }
  const db = new mod.PGlite();
  await db.exec(readFileSync(join(CENTRAL, 'schema.sql'), 'utf8'));
  return db;
}

async function seedComplete(db: any, expected: ExpectedCatalog, sidecarBytes: Map<string, Buffer>) {
  await db.query('INSERT INTO guide_libraries(location_id,index_hash,index_bytes,receipt) VALUES($1,$2,$3,$4::jsonb)',
    [expected.locationId, expected.indexHash, expected.indexBytes, JSON.stringify(expected.receipt)]);
  for (const s of expected.sidecars) {
    await db.query('INSERT INTO guide_sidecars(location_id,index_hash,name,content) VALUES($1,$2,$3,$4)',
      [expected.locationId, expected.indexHash, s.name, sidecarBytes.get(s.name)]);
  }
}

async function countRows(db: any, table: string): Promise<number> {
  const r = await db.query('SELECT count(*)::int AS n FROM ' + table);
  return r.rows[0].n;
}

test('status: an empty scope is absent (read-only); register without --apply is a dry run', async (t) => {
  const db = await openDb(t); if (!db) return;
  try {
    const q = db as unknown as Queryable;
    const s = await runGuideCatalogOperator({ command: 'status', input: fixture.input, db: q });
    assert.equal(s.ok, true);
    assert.equal(s.action, 'status');
    assert.equal(s.stateBefore, 'absent');
    assert.deepEqual(s.expected, { libraryRows: 1, sidecarRows: 26 });
    assert.deepEqual(s.observed, { libraryRows: 0, sidecarRows: 0 });
    assert.equal(await countRows(db, 'guide_libraries'), 0);
    assert.equal(await countRows(db, 'guide_sidecars'), 0);

    const plan = await runGuideCatalogOperator({ command: 'register', apply: false, input: fixture.input, db: q });
    assert.equal(plan.ok, true);
    assert.equal(plan.action, 'would-register');
    assert.equal(plan.stateBefore, 'absent');
    assert.equal(plan.stateAfter, null);
    assert.equal(await countRows(db, 'guide_libraries'), 0);

    await assert.rejects(() => runGuideCatalogOperator({ command: 'status', input: fixture.input, db: q,
      expectIndexHash: '0'.repeat(64) }), /scope mismatch/);
    await assert.rejects(() => runGuideCatalogOperator({ command: 'status', input: fixture.input, db: q,
      expectLocationId: 'another_location' }), /scope mismatch/);
  } finally { await db.close(); }
});

test('register: absent -> existing register-ghl call -> exact 1 + 26 readback -> idempotent none', async (t) => {
  const db = await openDb(t); if (!db) return;
  try {
    const q = db as unknown as Queryable;
    let calls = 0;
    const register = async () => { calls++; await seedComplete(db, fixture.expected, fixture.sidecarBytes); return { status: 0 }; };
    const r = await runGuideCatalogOperator({ command: 'register', apply: true, input: fixture.input, db: q, register });
    assert.equal(r.ok, true);
    assert.equal(r.action, 'registered');
    assert.equal(r.stateBefore, 'absent');
    assert.equal(r.stateAfter, 'complete');
    assert.deepEqual(r.observed, { libraryRows: 1, sidecarRows: 26 });
    assert.equal(calls, 1);
    assert.equal(await countRows(db, 'guide_libraries'), 1);
    assert.equal(await countRows(db, 'guide_sidecars'), 26);
    const names = await db.query("SELECT name FROM guide_sidecars WHERE name ~ '[.](jpg|vtt)$'");
    assert.equal(names.rows.length, 26);
    assert.equal(names.rows.filter((x: any) => x.name.endsWith('.jpg')).length, 13);
    assert.equal(names.rows.filter((x: any) => x.name.endsWith('.vtt')).length, 13);

    const again = await runGuideCatalogOperator({ command: 'register', apply: true, input: fixture.input, db: q, register });
    assert.equal(again.ok, true);
    assert.equal(again.action, 'none');
    assert.equal(again.stateBefore, 'complete');
    assert.equal(again.stateAfter, 'complete');
    assert.equal(calls, 1, 'a complete scope must not call register-ghl again');
    assert.equal(await countRows(db, 'guide_libraries'), 1);
    assert.equal(await countRows(db, 'guide_sidecars'), 26);
  } finally { await db.close(); }
});

test('partial state (library without its 26 sidecars) is blocked without any write', async (t) => {
  const db = await openDb(t); if (!db) return;
  try {
    const q = db as unknown as Queryable;
    await db.query('INSERT INTO guide_libraries(location_id,index_hash,index_bytes,receipt) VALUES($1,$2,$3,$4::jsonb)',
      [fixture.expected.locationId, fixture.expected.indexHash, fixture.expected.indexBytes, JSON.stringify(fixture.expected.receipt)]);
    let called = false;
    const register = async () => { called = true; return { status: 0 }; };
    const r = await runGuideCatalogOperator({ command: 'register', apply: true, input: fixture.input, db: q, register });
    assert.equal(r.ok, false);
    assert.equal(r.action, 'blocked');
    assert.equal(r.stateBefore, 'partial');
    assert.equal(r.observed.sidecarRows, 0);
    assert.equal(called, false);
    assert.equal(await countRows(db, 'guide_sidecars'), 0);
    const s = await runGuideCatalogOperator({ command: 'status', input: fixture.input, db: q });
    assert.equal(s.ok, false);
    assert.equal(s.stateBefore, 'partial');
  } finally { await db.close(); }
});

test('conflicting catalog state is blocked (receipt, content, unexpected sidecar) without write', async (t) => {
  const db = await openDb(t); if (!db) return;
  try {
    const q = db as unknown as Queryable;
    await seedComplete(db, fixture.expected, fixture.sidecarBytes);
    let called = false;
    const register = async () => { called = true; return { status: 0 }; };

    await db.query('UPDATE guide_sidecars SET content=$4 WHERE location_id=$1 AND index_hash=$2 AND name=$3',
      [fixture.expected.locationId, fixture.expected.indexHash, 'offer.jpg', Buffer.from('tampered')]);
    const bad = await runGuideCatalogOperator({ command: 'register', apply: true, input: fixture.input, db: q, register });
    assert.equal(bad.ok, false);
    assert.equal(bad.action, 'blocked');
    assert.equal(bad.stateBefore, 'conflict');
    assert.equal(called, false);
    assert.equal(bad.problems.some(p => p.includes('offer.jpg')), true);

    // restore content, then break the receipt only
    await db.query('UPDATE guide_sidecars SET content=$4 WHERE location_id=$1 AND index_hash=$2 AND name=$3',
      [fixture.expected.locationId, fixture.expected.indexHash, 'offer.jpg', fixture.sidecarBytes.get('offer.jpg')]);
    await db.query('UPDATE guide_libraries SET receipt=$3::jsonb WHERE location_id=$1 AND index_hash=$2',
      [fixture.expected.locationId, fixture.expected.indexHash, JSON.stringify({ locationId: LOCATION, folderId: 'other', files: {} })]);
    const badReceipt = await runGuideCatalogOperator({ command: 'status', input: fixture.input, db: q });
    assert.equal(badReceipt.stateBefore, 'conflict');
    assert.equal(badReceipt.problems.some(p => p.includes('receipt')), true);
  } finally { await db.close(); }
});

test('unexpected sidecar row is a conflict; other-location rows do not make this scope conflict', async (t) => {
  const db = await openDb(t); if (!db) return;
  try {
    const q = db as unknown as Queryable;
    // another location and another index_hash (same location) must remain irrelevant
    await db.query('INSERT INTO guide_libraries(location_id,index_hash,index_bytes,receipt) VALUES($1,$2,$3,$4::jsonb)',
      ['other_location', 'f'.repeat(64), Buffer.from('other'), JSON.stringify({ locationId: 'other_location', folderId: 'x', files: {} })]);
    await db.query('INSERT INTO guide_libraries(location_id,index_hash,index_bytes,receipt) VALUES($1,$2,$3,$4::jsonb)',
      [fixture.expected.locationId, 'e'.repeat(64), Buffer.from('legacy'), JSON.stringify({ locationId: LOCATION, folderId: 'old', files: {} })]);
    const before = await readCatalogState(q, fixture.expected);
    assert.equal(before.kind, 'absent');

    await seedComplete(db, fixture.expected, fixture.sidecarBytes);
    await db.query('INSERT INTO guide_sidecars(location_id,index_hash,name,content) VALUES($1,$2,$3,$4)',
      [fixture.expected.locationId, fixture.expected.indexHash, 'extra.jpg', Buffer.from('extra')]);
    const after = await readCatalogState(q, fixture.expected);
    assert.equal(after.kind, 'conflict');
    assert.deepEqual(after.unexpectedSidecars, ['extra.jpg']);
  } finally { await db.close(); }
});

test('readback after registration is required: no-op or failed register-ghl is a failure', async (t) => {
  const db = await openDb(t); if (!db) return;
  try {
    const q = db as unknown as Queryable;
    const noop = async () => ({ status: 0 });
    const r = await runGuideCatalogOperator({ command: 'register', apply: true, input: fixture.input, db: q, register: noop });
    assert.equal(r.ok, false);
    assert.equal(r.action, 'readback-missing');
    assert.equal(r.stateAfter, 'absent');
    assert.equal(await countRows(db, 'guide_libraries'), 0);

    const failed = async () => ({ status: 1 });
    const f = await runGuideCatalogOperator({ command: 'register', apply: true, input: fixture.input, db: q, register: failed });
    assert.equal(f.ok, false);
    assert.equal(f.action, 'register-failed');
  } finally { await db.close(); }
});

test('signed inputs are validated before any catalog access (tampered inputs reject)', async () => {
  assert.equal(fixture.expected.sidecars.length, 26);
  assert.equal(fixture.expected.indexHash, sha(fixture.expected.indexBytes));
  const badReceipt = join(fixture.dir, 'bad-protected.json');
  writeFileSync(badReceipt, '{}');
  assert.throws(() => buildExpectedCatalog({ ...fixture.input, ghlReceiptPath: badReceipt }),
    /protected GHL receipt/);
  const badSigning = join(fixture.dir, 'bad-signing.json');
  writeFileSync(badSigning, JSON.stringify({ ATS_MEDIA_INDEX_SHA256: '0'.repeat(64),
    ATS_MEDIA_SIGNATURE: fixture.expected.indexHash }));
  assert.throws(() => buildExpectedCatalog({ ...fixture.input, signingReceiptPath: badSigning }),
    /signing receipt/);
});

test('GUARD4: finalized receipt accepts pending ABSENT (real shape) or false; pending true is refused', () => {
  // The main fixture is the real finalized receipt shape: no `pending` field.
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(readFileSync(fixture.input.ghlReceiptPath, 'utf8')), 'pending'), false);
  assert.doesNotThrow(() => buildExpectedCatalog(fixture.input));

  const withFalse = makeFixture(false);
  assert.doesNotThrow(() => buildExpectedCatalog(withFalse.input));
  const withTrue = makeFixture(true);
  assert.throws(() => buildExpectedCatalog(withTrue.input), /pending/);
  rmSync(withFalse.dir, { recursive: true, force: true });
  rmSync(withTrue.dir, { recursive: true, force: true });
});

test('cleanup fixture directory', () => {
  rmSync(fixture.dir, { recursive: true, force: true });
});
