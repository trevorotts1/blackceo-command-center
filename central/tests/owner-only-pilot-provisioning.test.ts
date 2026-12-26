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
const DEC = readFileSync(C + '/migration-owner-only-pilot-observation-decision.sql', 'utf8')
const DEC_ROLL = readFileSync(C + '/rollback-owner-only-pilot-observation-decision.sql', 'utf8')
const PASS = ['r'.repeat(48), 'o'.repeat(48)]
const BASE_GRANTS = [
  'owner_only_pilot_state.SELECT', 'owner_only_pilot_state.INSERT',
  'owner_only_pilot_observation.SELECT', 'owner_only_pilot_observation.INSERT',
  'owner_only_pilot_observation.UPDATE',
].sort()
const LEDGER_GRANTS = ['owner_only_pilot_observation_decision.INSERT',
  'owner_only_pilot_observation_decision.SELECT'].sort()
const GRANTS_AFTER_LEDGER = [...BASE_GRANTS, ...LEDGER_GRANTS].sort()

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
    expectedMigrationSha256: P.sha256Hex(MIG), decisionMigrationSql: DEC,
    expectedDecisionMigrationSha256: P.sha256Hex(DEC), expectedDatabase: 'postgres',
    readerPassword: PASS[0], operatorPassword: PASS[1], ...extra })
}

test('provisioning: absent -> ordered base+ledger migrations and least-privilege roles', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    const before = await P.inspectOwnerOnlyStore(client)
    assert.equal(before.migrationState, 'absent')
    assert.equal(before.ledgerState, 'absent')
    assert.equal(before.ok, false)
    assert.deepEqual(before.problems, ['migration.absent'])
    assert.equal(Object.keys(before.roles).length, 0)
    assert.equal(before.objects.installationsTable, true)

    const result = await provision(client)
    assert.equal(result.ok, true)
    assert.equal(result.action, 'apply')
    assert.equal(result.loginState, 'enabled')
    assert.equal(result.ledgerState, 'applied')

    const after = await P.inspectOwnerOnlyStore(client)
    assert.equal(after.ok, true, JSON.stringify(after.problems))
    assert.deepEqual(after.problems, [])
    assert.equal(after.loginState, 'enabled')
    assert.equal(after.ledgerState, 'applied')
    assert.equal(after.objects.decisionLedgerTable, true)
    assert.equal(after.objects.decisionLedgerFunction, true)
    assert.equal(after.objects.decisionLedgerTriggers, 1)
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
    assert.deepEqual(after.grants[P.ROLE_NAMES.operatorLogin], GRANTS_AFTER_LEDGER)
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

test('provisioning: ledger absent accepts exactly the base grants, not ledger grants', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await db.exec(MIG) // base migration only; the ledger migration was not applied
    const s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.migrationState, 'applied')
    assert.equal(s.ledgerState, 'absent')
    assert.equal(s.ok, true, JSON.stringify(s.problems))
    assert.deepEqual(s.grants[P.ROLE_NAMES.operatorLogin], BASE_GRANTS)
    assert.equal(s.objects.decisionLedgerTable, false)
  } finally { await db.close() }
})

test('provisioning: checked role attributes reject a privileged role and unexpected ledger grants', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await provision(client)
    await db.exec("ALTER ROLE ats_owner_only_login CREATEDB")
    let bad = await P.inspectOwnerOnlyStore(client)
    assert.equal(bad.ok, false)
    assert.ok(bad.problems.includes('role.privileged:ats_owner_only_login:rolcreatedb'), JSON.stringify(bad.problems))
    await db.exec("ALTER ROLE ats_owner_only_login NOCREATEDB")
    assert.equal((await P.inspectOwnerOnlyStore(client)).ok, true)

    // Fail closed on an unexpected extra privilege on the decision ledger (UPDATE is not granted).
    await db.exec("GRANT UPDATE ON owner_only_pilot_observation_decision TO ats_owner_only_operator")
    bad = await P.inspectOwnerOnlyStore(client)
    assert.equal(bad.ok, false)
    assert.ok(bad.problems.includes('grants.operator.unexpected:owner_only_pilot_observation_decision.UPDATE'), JSON.stringify(bad.problems))
    await db.exec("REVOKE UPDATE ON owner_only_pilot_observation_decision FROM ats_owner_only_operator")
    assert.equal((await P.inspectOwnerOnlyStore(client)).ok, true)
  } finally { await db.close() }
})

test('provisioning: post-ledger disable preserves evidence and enable restores', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await provision(client)
    const off = await P.setOwnerOnlyStoreEnabled(client, false, {reason: 'synthetic test disable'})
    assert.equal(off.ok, true); assert.equal(off.changed, true); assert.equal(off.loginState, 'disabled')
    assert.equal(off.evidencePreserved, true)
    assert.deepEqual(off.evidenceBefore, off.evidenceAfter)
    assert.equal(off.evidenceBefore.installations, 1)
    assert.equal(off.evidenceBefore.observationDecision, 0)
    let s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true, JSON.stringify(s.problems)); assert.equal(s.loginState, 'disabled')
    assert.equal(s.roles[P.ROLE_NAMES.readerLogin].rolcanlogin, false)
    assert.equal(s.roles[P.ROLE_NAMES.operatorLogin].rolcanlogin, false)
    assert.equal(s.privileges.reader.connect, false)
    assert.equal(s.privileges.operator.connect, false)
    assert.equal(s.grants[P.ROLE_NAMES.operatorLogin].length, 7)

    const again = await P.setOwnerOnlyStoreEnabled(client, false)
    assert.equal(again.changed, false)

    const on = await P.setOwnerOnlyStoreEnabled(client, true)
    assert.equal(on.ok, true); assert.equal(on.changed, true); assert.equal(on.loginState, 'enabled')
    s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true); assert.equal(s.loginState, 'enabled')
    assert.equal(s.privileges.reader.connect, true); assert.equal(s.privileges.operator.connect, true)
  } finally { await db.close() }
})

test('provisioning: a mid-transaction failure after the ledger migration rolls back everything', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    const brokenDec = DEC.replace(/COMMIT;\s*$/, 'SELECT 1/0;\nCOMMIT;\n')
    await assert.rejects(() => provision(client, { decisionMigrationSql: brokenDec,
      expectedDecisionMigrationSha256: P.sha256Hex(brokenDec) }),
      /division by zero|cannot insert|numeric/i)
    const s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.migrationState, 'absent')
    assert.equal(s.ledgerState, 'absent')
    assert.equal(Object.keys(s.roles).length, 0)
    assert.equal(s.objects.stateTable, false)
    assert.equal(s.objects.runtimeView, false)
    assert.equal(s.objects.decisionLedgerTable, false)
    assert.equal(s.objects.stateTriggers, 0)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM installations')).rows[0].n, 1)
  } finally { await db.close() }
})

test('provisioning: safe disable first, ledger-first rollback, installations preserved, re-provision works', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await provision(client)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM installations')).rows[0].n, 1)
    const rb = await P.rollbackOwnerOnlyStore(client, { rollbackSql: ROLL,
      expectedRollbackSha256: P.sha256Hex(ROLL), decisionRollbackSql: DEC_ROLL,
      expectedDecisionRollbackSha256: P.sha256Hex(DEC_ROLL) })
    assert.equal(rb.ok, true); assert.equal(rb.migrationStateAfter, 'absent')
    assert.equal(rb.ledgerStateAfter, 'absent')
    assert.equal(rb.safeDisable, true)
    assert.equal(rb.evidencePreservedBeforeRollback, true)
    assert.deepEqual(rb.rollbackOrder, ['observation_decision', 'owner_only_store'])
    assert.equal(rb.ledgerMigrationWasApplied, true)
    assert.equal(rb.installationsBefore, 1); assert.equal(rb.installationsAfter, 1)
    let s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.migrationState, 'absent'); assert.equal(s.ledgerState, 'absent')
    assert.equal(s.objects.stateTable, false); assert.equal(s.objects.runtimeView, false)
    assert.equal(s.objects.decisionLedgerTable, false)
    assert.equal(s.roles[P.ROLE_NAMES.readerLogin].rolcanlogin, false)
    assert.equal(s.roles[P.ROLE_NAMES.operatorLogin].rolcanlogin, false)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM installations')).rows[0].n, 1)

    const again = await provision(client, { readerPassword: 'R'.repeat(48) + '2', operatorPassword: 'O'.repeat(48) + '2' })
    assert.equal(again.ok, true)
    s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true, JSON.stringify(s.problems))
    assert.equal(s.loginState, 'enabled')
    assert.equal(s.ledgerState, 'applied')
    assert.deepEqual(s.grants[P.ROLE_NAMES.operatorLogin], GRANTS_AFTER_LEDGER)
  } finally { await db.close() }
})

test('provisioning: unknown expected database is refused before any change', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await assert.rejects(() => provision(client, { expectedDatabase: 'not-this-db' }), /does not match the required target/i)
    const s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.migrationState, 'absent'); assert.equal(s.ledgerState, 'absent')
  } finally { await db.close() }
})

test('provisioning: operator URL is verify-full CA-pinned and reader URL stays bare', () => {
  const ca = '/Volumes/mac mini m4/approved CA.pem'
  const url = new URL(P.operatorLoginUrl('ep-test.neon.tech', 5432, 'neondb',
    P.ROLE_NAMES.operatorLogin, 'operator-password', ca))
  assert.equal(url.searchParams.get('sslmode'), 'verify-full')
  assert.equal(url.searchParams.get('sslrootcert'), ca)
  assert.deepEqual([...url.searchParams.keys()].sort(), ['sslmode', 'sslrootcert'])
  assert.equal(url.username, P.ROLE_NAMES.operatorLogin)
  assert.equal(url.pathname, '/neondb')
  assert.equal(P.operatorExpectedTarget('ep-test.neon.tech', 5432, 'neondb'), 'ep-test.neon.tech:5432/neondb')
  const reader = new URL(P.loginUrl('ep-test-pooler.neon.tech', 'neondb', P.ROLE_NAMES.readerLogin, 'reader-password'))
  assert.equal(reader.search, '')
})

test('provisioning: PG16+/18 creator ADMIN-only memberships are inspected and accepted without SET/inherit', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await provision(client)
    await db.exec('CREATE ROLE neondb_owner CREATEROLE')
    for (const role of Object.values(P.ROLE_NAMES)) {
      await db.exec(`GRANT ${role} TO neondb_owner WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`)
    }
    let s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true, JSON.stringify(s.problems))
    assert.equal(s.creatorAdminOnlyEdges, 4)
    assert.equal(s.loginState, 'enabled')

    // A non-CREATEROLE member with an admin option is NOT the PostgreSQL creator
    // edge; it must still fail closed as an unexpected membership.
    await db.exec('CREATE ROLE weak_creator')
    await db.exec('GRANT ats_owner_only_reader TO weak_creator WITH ADMIN OPTION, INHERIT FALSE, SET FALSE')
    s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, false)
    assert.ok(s.problems.includes('membership.unexpected:weak_creator>ats_owner_only_reader'), JSON.stringify(s.problems))
  } finally { await db.close() }
})

test('provisioning: existing base-only disabled installation preflight -> apply-ledger -> contract', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    await db.exec(MIG) // base migration only = disabled-by-default (no state/observation rows)
    await db.exec('CREATE ROLE neondb_owner CREATEROLE')
    for (const role of Object.values(P.ROLE_NAMES)) {
      await db.exec(`GRANT ${role} TO neondb_owner WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`)
    }
    const pre = await P.preflightLedgerUpgrade(client)
    assert.equal(pre.ok, true, JSON.stringify(pre.problems))
    assert.equal(pre.ready, true); assert.equal(pre.ledgerState, 'absent')
    assert.equal(pre.stateRows, 0); assert.equal(pre.observationRows, 0)
    assert.equal(pre.installations, 1); assert.equal(pre.nextAction, 'apply-ledger')
    assert.equal(pre.creatorAdminOnlyEdges, 4)

    const result = await P.applyLedgerUpgrade(client, { decisionMigrationSql: DEC,
      expectedDecisionMigrationSha256: P.sha256Hex(DEC), expectedDatabase: 'postgres' })
    assert.equal(result.ok, true); assert.equal(result.action, 'apply-ledger')
    assert.deepEqual(result.migrationOrder, ['owner_only_store(existing)', 'observation_decision(applied)'])
    assert.equal(result.ledgerState, 'applied'); assert.equal(result.loginState, 'enabled')
    assert.equal(result.creatorAdminOnlyEdges, 4)
    let s = await P.inspectOwnerOnlyStore(client)
    assert.equal(s.ok, true, JSON.stringify(s.problems)); assert.equal(s.ledgerState, 'applied')
    assert.deepEqual(s.grants[P.ROLE_NAMES.operatorLogin], GRANTS_AFTER_LEDGER)
    assert.equal(s.privileges.reader.temporary, false)
    const pre2 = await P.preflightLedgerUpgrade(client)
    assert.equal(pre2.ok, false); assert.ok(pre2.problems.includes('ledger.already_applied'))
  } finally { await db.close() }
})

test('provisioning: ledger-upgrade preflight rejects a fresh/absent installation', async (t) => {
  if (!PGlite) { t.skip('PGlite unavailable'); return }
  const { db, client } = await fixture()
  try {
    const pre = await P.preflightLedgerUpgrade(client)
    assert.equal(pre.ok, false)
    assert.ok(pre.problems.includes('migration.absent'))
    assert.equal(pre.nextAction, null)
  } finally { await db.close() }
})
