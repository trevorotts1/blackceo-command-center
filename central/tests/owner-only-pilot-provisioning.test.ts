// @ts-nocheck
// Synthetic PGlite fixture for the owner-only pilot store provisioning tool.
// It exercises only local in-process PostgreSQL WASM; no Neon, no credentials, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

import {PGlite} from '@electric-sql/pglite'
import * as P from '../tools/provision-owner-only-store.mjs'
const C = fileURLToPath(new URL('..', import.meta.url))
const MIG = readFileSync(C + '/migration-owner-only-pilot-store.sql', 'utf8')
const ROLL = readFileSync(C + '/rollback-owner-only-pilot-store.sql', 'utf8')
const PASS = ['r'.repeat(48), 'o'.repeat(48)]

async function fixture() {
  const db = new PGlite()
  await db.exec(`CREATE TABLE installations (
    id text PRIMARY KEY, scope jsonb NOT NULL, business text NOT NULL,
    owner_hash text NOT NULL, release_hash text NOT NULL, media_hash text NOT NULL,
    key_box text NOT NULL, key_hash text UNIQUE NOT NULL,
    epoch bigint NOT NULL DEFAULT 1, active boolean NOT NULL DEFAULT true
  );`)
  await db.exec(`DO $$ BEGIN
    EXECUTE format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  END $$;
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;`)
  await db.query("INSERT INTO installations (id,scope,business,owner_hash,release_hash,media_hash,key_box,key_hash) VALUES ('fixture-a','{}','Synthetic',repeat('c',64),repeat('d',64),'','key-box-1','key-hash-1')")
  const client = { query: (text, params) => db.query(text, params), exec: text => db.exec(text) }
  return { db, client }
}

async function provision(client, extra = {}) {
  return P.provisionOwnerOnlyStore(client, { migrationSql: MIG,
    expectedMigrationSha256: P.sha256Hex(MIG), expectedDatabase: 'postgres',
    readerPassword: PASS[0], operatorPassword: PASS[1], ...extra })
}

test('provisioning: absent -> canonical migration + least-privilege reader/operator roles', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    const before = await P.inspectOwnerOnlyStore(client)
    assert.equal(before.migrationState, 'absent')
    assert.equal(before.ok, false)
    assert.deepEqual(before.problems, ['migration.absent'])
    assert.equal(Object.keys(before.roles).length, 0)
    assert.equal(before.objects.installationsTable, true)

    const result = await provision(client)
    assert.equal(result.ok, true)
    assert.equal(result.action, 'apply')
    assert.equal(result.loginState, 'enabled')

    const after = await P.inspectOwnerOnlyStore(client)
    assert.equal(after.ok, true, JSON.stringify(after.problems))
    assert.deepEqual(after.problems, [])
    assert.equal(after.loginState, 'enabled')
    assert.equal(Object.keys(after.roles).length, 4)
    for (const name of [P.ROLE_NAMES.readerLogin, P.ROLE_NAMES.operatorLogin]) {
      const a = after.roles[name]
      assert.equal(a.rolcanlogin, true)
      assert.equal(a.rolinherit, true)
      for (const f of ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls']) assert.equal(a[f], false)
    }
    assert.equal(after.roles[P.ROLE_NAMES.readerGroup].rolcanlogin, false)
    assert.equal(after.roles[P.ROLE_NAMES.operatorGroup].rolcanlogin, false)
    assert.deepEqual(after.grants[P.ROLE_NAMES.readerLogin], [])
    assert.deepEqual(after.grants[P.ROLE_NAMES.operatorLogin], [
      'owner_only_pilot_observation.INSERT', 'owner_only_pilot_observation.SELECT',
      'owner_only_pilot_observation.UPDATE', 'owner_only_pilot_state.INSERT',
      'owner_only_pilot_state.SELECT'])
    assert.equal(after.memberships.length, 2)
    assert.equal(after.privileges.functions.readerRead, true)
    assert.equal(after.privileges.functions.readerLock, false)
    assert.equal(after.privileges.functions.operatorRead, false)
    assert.equal(after.privileges.functions.operatorLock, true)
    assert.equal(after.privileges.reader.temporary, false)
    assert.equal(after.objects.stateTriggers, 2)

    // The evidence/result object never contains a generated password.
    const serialized = JSON.stringify(result) + JSON.stringify(after)
    assert.equal(serialized.includes(PASS[0]), false)
    assert.equal(serialized.includes(PASS[1]), false)

    // A second apply must refuse, not re-apply or rotate.
    await assert.rejects(() => provision(client), /already applied/i)
    const still = await P.inspectOwnerOnlyStore(client)
    assert.equal(still.ok, true)
  } finally { await db.close() }
})

test('provisioning: checked role attributes reject a privileged role', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await provision(client)
    await db.exec("ALTER ROLE ats_owner_only_login CREATEDB")
    const bad = await P.inspectOwnerOnlyStore(client)
    assert.equal(bad.ok, false)
    assert.ok(bad.problems.includes('role.privileged:ats_owner_only_login:rolcreatedb'), JSON.stringify(bad.problems))
    await db.exec("ALTER ROLE ats_owner_only_login NOCREATEDB")
    assert.equal((await P.inspectOwnerOnlyStore(client)).ok, true)
  } finally { await db.close() }
})

test('provisioning: disable revokes login+connect reversibly and enable restores', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await provision(client)
    const off = await P.setOwnerOnlyStoreEnabled(client, false, {reason: 'synthetic test disable'})
    assert.equal(off.ok, true); assert.equal(off.changed, true); assert.equal(off.loginState, 'disabled')
    let s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true, JSON.stringify(s.problems)); assert.equal(s.loginState, 'disabled')
    assert.equal(s.roles[P.ROLE_NAMES.readerLogin].rolcanlogin, false)
    assert.equal(s.roles[P.ROLE_NAMES.operatorLogin].rolcanlogin, false)
    assert.equal(s.privileges.reader.connect, false)
    assert.equal(s.privileges.operator.connect, false)
    assert.equal(s.grants[P.ROLE_NAMES.operatorLogin].length, 5)

    const again = await P.setOwnerOnlyStoreEnabled(client, false)
    assert.equal(again.changed, false)

    const on = await P.setOwnerOnlyStoreEnabled(client, true)
    assert.equal(on.ok, true); assert.equal(on.changed, true); assert.equal(on.loginState, 'enabled')
    s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true); assert.equal(s.loginState, 'enabled')
    assert.equal(s.privileges.reader.connect, true); assert.equal(s.privileges.operator.connect, true)
  } finally { await db.close() }
})

test('provisioning: a mid-transaction failure rolls back every object and role', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    const broken = MIG.replace(/COMMIT;\s*$/, 'SELECT 1/0;\nCOMMIT;\n')
    await assert.rejects(() => P.provisionOwnerOnlyStore(client, { migrationSql: broken,
      readerPassword: PASS[0], operatorPassword: PASS[1] }))
    const s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.migrationState, 'absent')
    assert.equal(Object.keys(s.roles).length, 0)
    assert.equal(s.objects.stateTable, false)
    assert.equal(s.objects.runtimeView, false)
    assert.equal(s.objects.stateTriggers, 0)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM installations')).rows[0].n, 1)
  } finally { await db.close() }
})

test('provisioning: canonical rollback preserves installations and re-provision works', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await provision(client)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM installations')).rows[0].n, 1)
    const rb = await P.rollbackOwnerOnlyStore(client, { rollbackSql: ROLL,
      expectedRollbackSha256: P.sha256Hex(ROLL) })
    assert.equal(rb.ok, true); assert.equal(rb.migrationStateAfter, 'absent')
    assert.equal(rb.installationsBefore, 1); assert.equal(rb.installationsAfter, 1)
    let s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.migrationState, 'absent')
    assert.equal(s.objects.stateTable, false); assert.equal(s.objects.runtimeView, false)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM installations')).rows[0].n, 1)

    const again = await provision(client, { readerPassword: 'R'.repeat(48) + '2', operatorPassword: 'O'.repeat(48) + '2' })
    assert.equal(again.ok, true)
    s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true, JSON.stringify(s.problems))
    assert.equal(s.loginState, 'enabled')
  } finally { await db.close() }
})

test('provisioning: unknown expected database is refused before any change', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await assert.rejects(() => provision(client, { expectedDatabase: 'not-this-db' }), /does not match the required target/i)
    assert.equal((await P.inspectOwnerOnlyStore(client)).migrationState, 'absent')
  } finally { await db.close() }
})