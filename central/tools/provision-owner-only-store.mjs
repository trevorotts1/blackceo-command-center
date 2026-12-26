// Provision the owner-only pilot store on an EXISTING Skill 87 database.
//
// This is the follow-up to central/tools/bootstrap-neon.mjs (new empty DB only):
// it applies the canonical owner-only pilot migration to an existing database
// and creates distinct managed credentials for its two least-privilege logins.
// It never prints or embeds a URL or password in stdout/evidence; credential
// URLs go only to new owner-only files chosen by the operator.
//
// Read-only unless --apply is given. No live calls are made by this tool until
// an operator runs it with a real admin URL file.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, readFile, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';

export class Refused extends Error {}

export function requireInput(condition, message) {
  if (!condition) throw new Refused(message);
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

export const ROLE_NAMES = Object.freeze({
  readerGroup: 'ats_owner_only_reader',
  readerLogin: 'ats_owner_only_login',
  operatorGroup: 'ats_owner_only_operator',
  operatorLogin: 'ats_owner_only_operator_login',
});

const ALL_ROLES = Object.values(ROLE_NAMES);
const GROUPS = [ROLE_NAMES.readerGroup, ROLE_NAMES.operatorGroup];
const LOGINS = [ROLE_NAMES.readerLogin, ROLE_NAMES.operatorLogin];
const LOGIN_GROUPS = new Map([[ROLE_NAMES.readerLogin, ROLE_NAMES.readerGroup],
  [ROLE_NAMES.operatorLogin, ROLE_NAMES.operatorGroup]]);
const EXPECTED_OPERATOR_GRANTS = [
  'owner_only_pilot_state.SELECT', 'owner_only_pilot_state.INSERT',
  'owner_only_pilot_observation.SELECT', 'owner_only_pilot_observation.INSERT',
  'owner_only_pilot_observation.UPDATE',
];
// Item 2's approved observation-decision ledger migration grants exactly these two extra
// privileges to ats_owner_only_operator (never to the reader or to PUBLIC). They are
// allowed ONLY while the complete approved ledger migration is present; every other
// grant stays fail-closed.
const EXPECTED_LEDGER_GRANTS = [
  'owner_only_pilot_observation_decision.SELECT',
  'owner_only_pilot_observation_decision.INSERT',
];
const ROLE_FIELDS = ['rolinherit', 'rolcanlogin', 'rolsuper', 'rolcreatedb', 'rolcreaterole',
  'rolreplication', 'rolbypassrls'];

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATION_FILE = join(HERE, '..', 'migration-owner-only-pilot-store.sql');
export const DEFAULT_ROLLBACK_FILE = join(HERE, '..', 'rollback-owner-only-pilot-store.sql');
export const DEFAULT_DECISION_MIGRATION_FILE = join(HERE, '..', 'migration-owner-only-pilot-observation-decision.sql');
export const DEFAULT_DECISION_ROLLBACK_FILE = join(HERE, '..', 'rollback-owner-only-pilot-observation-decision.sql');

export function transactionBody(sql) {
  const match = /^(?:[ \t]*(?:--[^\r\n]*)?\r?\n)*BEGIN;[ \t]*\r?\n([\s\S]+)\r?\nCOMMIT;\s*$/u.exec(sql);
  requireInput(match && !/^\s*(?:BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|END|ABORT|PREPARE\s+TRANSACTION)\s*;\s*$/imu.test(match[1]),
    'Review the transaction boundaries of the canonical SQL file.');
  return match[1];
}

function queryMulti(client, sql) {
  return typeof client.exec === 'function' ? client.exec(sql) : client.query(sql);
}

function sqlList(values) {
  return values.map(value => `'${value.replaceAll("'", "''")}'`).join(', ');
}

export async function readProvisioningSnapshot(client) {
  const { rows: [db] } = await client.query(`SELECT current_database() AS database,
    current_user AS current_user,
    has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_public,
    r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls
    FROM pg_roles r WHERE r.rolname = current_user`);
  const { rows: [objects] } = await client.query(`SELECT
    to_regclass('public.installations') IS NOT NULL AS installations_table,
    to_regclass('public.owner_only_pilot_state') IS NOT NULL AS state_table,
    to_regclass('public.owner_only_pilot_observation') IS NOT NULL AS observation_table,
    to_regclass('public.owner_only_pilot_runtime_v1') IS NOT NULL AS runtime_view,
    to_regprocedure('public.owner_only_pilot_runtime_read(text,bigint,text)') IS NOT NULL AS runtime_read,
    to_regprocedure('public.owner_only_pilot_lock_installation(text)') IS NOT NULL AS lock_installation,
    (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('owner_only_pilot_state_no_mutate',
       'owner_only_pilot_state_no_truncate_trg')) AS state_triggers,
    to_regclass('public.owner_only_pilot_observation_decision') IS NOT NULL AS decision_table,
    to_regprocedure('public.owner_only_pilot_observation_decision_immutable()') IS NOT NULL AS decision_function,
    (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'owner_only_pilot_observation_decision_immutable_trg'
        AND c.relname = 'owner_only_pilot_observation_decision') AS decision_triggers`);
  const { rows: roleRows } = await client.query(
    `SELECT rolname, rolinherit, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
       rolvaliduntil IS NULL AS no_validuntil
     FROM pg_roles WHERE rolname IN (${sqlList(ALL_ROLES)}) ORDER BY rolname`);
  const { rows: membershipRows } = await client.query(
    `SELECT m.rolname AS member, g.rolname AS granted_role, am.inherit_option, am.set_option,
       am.admin_option, m.rolcreaterole AS member_createrole, m.rolsuper AS member_superuser
     FROM pg_auth_members am JOIN pg_roles m ON m.oid = am.member JOIN pg_roles g ON g.oid = am.roleid
     WHERE m.rolname IN (${sqlList(ALL_ROLES)}) OR g.rolname IN (${sqlList(ALL_ROLES)})
     ORDER BY 1, 2`);
  const { rows: tablePrivilegeRows } = await client.query(
    `SELECT r.rolname, c.relname, p.priv,
       has_table_privilege(r.rolname, c.oid, p.priv) AS allowed
     FROM pg_roles r JOIN pg_class c ON c.relkind IN ('r', 'p', 'v', 'm')
     JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'),
       ('REFERENCES'), ('TRIGGER')) AS p(priv)
     WHERE r.rolname IN (${sqlList(LOGINS)}) ORDER BY 1, 2, 3`);
  const roleSet = new Set(roleRows.map(row => row.rolname));
  const privExpr = (role, expr, alias) => roleSet.has(role) ? `${expr} AS ${alias}` : `NULL::boolean AS ${alias}`;
  const privilegeExpressions = [];
  for (const [prefix, role] of [['reader', ROLE_NAMES.readerLogin], ['operator', ROLE_NAMES.operatorLogin]]) {
    privilegeExpressions.push(
      privExpr(role, `has_database_privilege('${role}', current_database(), 'CONNECT')`, prefix + '_connect'),
      privExpr(role, `has_database_privilege('${role}', current_database(), 'CREATE')`, prefix + '_db_create'),
      privExpr(role, `has_database_privilege('${role}', current_database(), 'TEMPORARY')`, prefix + '_temporary'),
      privExpr(role, `has_schema_privilege('${role}', 'public', 'USAGE')`, prefix + '_usage'),
      privExpr(role, `has_schema_privilege('${role}', 'public', 'CREATE')`, prefix + '_schema_create'),
    );
  }
  const { rows: [privilegeRow] } = await client.query(`SELECT ${privilegeExpressions.join(', ')}`);
  const hasReadFunction = Boolean(objects.runtime_read);
  const hasLockFunction = Boolean(objects.lock_installation);
  let functions = { readerRead: null, readerLock: null, operatorRead: null, operatorLock: null };
  if (hasReadFunction || hasLockFunction) {
    const parts = [];
    if (hasReadFunction) parts.push(
      privExpr(ROLE_NAMES.readerLogin, `has_function_privilege('${ROLE_NAMES.readerLogin}', 'owner_only_pilot_runtime_read(text,bigint,text)', 'EXECUTE')`, 'reader_read'),
      privExpr(ROLE_NAMES.operatorLogin, `has_function_privilege('${ROLE_NAMES.operatorLogin}', 'owner_only_pilot_runtime_read(text,bigint,text)', 'EXECUTE')`, 'operator_read'));
    if (hasLockFunction) parts.push(
      privExpr(ROLE_NAMES.readerLogin, `has_function_privilege('${ROLE_NAMES.readerLogin}', 'owner_only_pilot_lock_installation(text)', 'EXECUTE')`, 'reader_lock'),
      privExpr(ROLE_NAMES.operatorLogin, `has_function_privilege('${ROLE_NAMES.operatorLogin}', 'owner_only_pilot_lock_installation(text)', 'EXECUTE')`, 'operator_lock'));
    if (parts.length) {
      const { rows: [fn] } = await client.query(`SELECT ${parts.join(', ')}`);
      functions = { readerRead: fn.reader_read ?? null, readerLock: fn.reader_lock ?? null,
        operatorRead: fn.operator_read ?? null, operatorLock: fn.operator_lock ?? null };
    }
  }
  const grants = Object.fromEntries(LOGINS.map(role => [role, []]));
  for (const row of tablePrivilegeRows) {
    if (row.allowed) grants[row.rolname].push(`${row.relname}.${row.priv}`);
  }
  for (const role of LOGINS) grants[role].sort();
  const migrationState = !Object.values({ stateTable: objects.state_table,
    observationTable: objects.observation_table, runtimeView: objects.runtime_view,
    runtimeRead: objects.runtime_read, lockInstallation: objects.lock_installation}).some(Boolean)
    ? 'absent' : (objects.state_table && objects.observation_table && objects.runtime_view &&
      objects.runtime_read && objects.lock_installation && objects.state_triggers === 2 ? 'applied' : 'partial');
  const ledgerFlags = [objects.decision_table, objects.decision_function, objects.decision_triggers === 1];
  const ledgerState = ledgerFlags.every(Boolean) ? 'applied' : (ledgerFlags.some(Boolean) ? 'partial' : 'absent');
  return {
    database: db.database, currentUser: db.current_user,
    admin: { superuser: Boolean(db.rolsuper), createrole: Boolean(db.rolcreaterole),
      createPublic: Boolean(db.can_create_public) },
    objects: { installationsTable: Boolean(objects.installations_table), stateTable: Boolean(objects.state_table),
      observationTable: Boolean(objects.observation_table), runtimeView: Boolean(objects.runtime_view),
      runtimeRead: Boolean(objects.runtime_read), lockInstallation: Boolean(objects.lock_installation),
      stateTriggers: Number(objects.state_triggers),
      decisionLedgerTable: Boolean(objects.decision_table), decisionLedgerFunction: Boolean(objects.decision_function),
      decisionLedgerTriggers: Number(objects.decision_triggers) },
    migrationState,
    ledgerState,
    roles: Object.fromEntries(roleRows.map(row => [row.rolname, row])),
    memberships: membershipRows,
    grants,
    privileges: {
      reader: { connect: privilegeRow.reader_connect, dbCreate: privilegeRow.reader_db_create,
        temporary: privilegeRow.reader_temporary, usage: privilegeRow.reader_usage,
        schemaCreate: privilegeRow.reader_schema_create },
      operator: { connect: privilegeRow.operator_connect, dbCreate: privilegeRow.operator_db_create,
        temporary: privilegeRow.operator_temporary, usage: privilegeRow.operator_usage,
        schemaCreate: privilegeRow.operator_schema_create },
      functions,
    },
  };
}

export function evaluateProvisioningContract(snapshot) {
  const problems = [];
  if (snapshot.migrationState !== 'applied') {
    return { ok: false, loginState: 'absent', ledgerState: snapshot.ledgerState ?? 'absent',
      problems: ['migration.' + snapshot.migrationState] };
  }
  if (snapshot.ledgerState === 'partial') problems.push('ledger.partial_migration');
  const roles = snapshot.roles;
  const loginCanLogin = LOGINS.map(role => roles[role]?.rolcanlogin === true);
  const loginState = loginCanLogin.every(Boolean) ? 'enabled' : (loginCanLogin.some(Boolean) ? 'mixed' : 'disabled');
  if (loginState === 'mixed') problems.push('logins.mixed_state');
  for (const name of ALL_ROLES) {
    const attrs = roles[name];
    if (!attrs) { problems.push('role.missing:' + name); continue; }
    for (const field of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls']) {
      if (attrs[field] === true) problems.push('role.privileged:' + name + ':' + field);
    }
    if (attrs.rolinherit !== true) problems.push('role.not_inherit:' + name);
    if (attrs.no_validuntil !== true) problems.push('role.validuntil_set:' + name);
    if (GROUPS.includes(name) && attrs.rolcanlogin === true) problems.push('group.can_login:' + name);
  }
  if (loginState === 'enabled') {
    for (const name of LOGINS) if (roles[name]?.rolcanlogin !== true) problems.push('login.not_enabled:' + name);
  } else if (loginState === 'disabled') {
    for (const name of LOGINS) if (roles[name]?.rolcanlogin !== false) problems.push('login.not_disabled:' + name);
  }
  const expectedPairs = new Set(Array.from(LOGIN_GROUPS, ([login, group]) => login + '>' + group));
  const allPairs = new Set(snapshot.memberships.map(row => row.member + '>' + row.granted_role));
  for (const pair of expectedPairs) if (!allPairs.has(pair)) problems.push('membership.missing:' + pair);
  const creatorAdminEdges = new Set();
  for (const row of snapshot.memberships) {
    const pair = row.member + '>' + row.granted_role;
    if (expectedPairs.has(pair)) {
      if (row.inherit_option !== true || row.set_option !== true) problems.push('membership.options:' + row.member);
      // The effective application memberships must not carry ADMIN OPTION.
      if (row.admin_option === true) problems.push('membership.admin_option:' + row.member);
      continue;
    }
    // PostgreSQL 16+ makes the CREATEROLE creator an ADMIN-only member of a role it
    // created: admin_option=true, inherit_option=false, set_option=false. That grants no
    // privilege and cannot SET ROLE; accept only this exact shape for our four role
    // names, and never silently drop any other membership edge.
    const creatorAdminOnly = row.admin_option === true && row.inherit_option === false &&
      row.set_option === false && (row.member_createrole === true || row.member_superuser === true) &&
      ALL_ROLES.includes(row.granted_role);
    if (creatorAdminOnly) { creatorAdminEdges.add(pair); continue; }
    problems.push('membership.unexpected:' + pair);
  }
  const dbConnect = loginState === 'enabled';
  for (const [key, role] of [['reader', ROLE_NAMES.readerLogin], ['operator', ROLE_NAMES.operatorLogin]]) {
    const p = snapshot.privileges[key];
    if (p.connect !== dbConnect) problems.push('db.connect:' + key + ':expected=' + dbConnect);
    if (p.dbCreate !== false) problems.push('db.create:' + key);
    if (p.temporary !== false) problems.push('db.temporary:' + key);
    if (p.usage !== true) problems.push('schema.usage:' + key);
    if (p.schemaCreate !== false) problems.push('schema.create:' + key);
  }
  const fns = snapshot.privileges.functions;
  if (fns.readerRead !== true) problems.push('fn.reader.read');
  if (fns.readerLock !== false) problems.push('fn.reader.lock');
  if (fns.operatorRead !== false) problems.push('fn.operator.read');
  if (fns.operatorLock !== true) problems.push('fn.operator.lock');
  const readerGrants = snapshot.grants[ROLE_NAMES.readerLogin];
  if (readerGrants.length !== 0) problems.push('grants.reader.unexpected:' + readerGrants.join(','));
  const operatorGrants = snapshot.grants[ROLE_NAMES.operatorLogin];
  const actualGrants = new Set(operatorGrants);
  const expectedGrants = new Set(EXPECTED_OPERATOR_GRANTS);
  // The approved decision ledger is optional. Its exact extra operator grants are
  // accepted only when the complete ledger migration (table + immutable fn + trigger)
  // is present; without it, ledger grants remain unexpected (fail closed).
  if (snapshot.ledgerState === 'applied') {
    for (const grant of EXPECTED_LEDGER_GRANTS) expectedGrants.add(grant);
  }
  for (const grant of expectedGrants) if (!actualGrants.has(grant)) problems.push('grants.operator.missing:' + grant);
  for (const grant of actualGrants) if (!expectedGrants.has(grant)) problems.push('grants.operator.unexpected:' + grant);
  return { ok: problems.length === 0, loginState, ledgerState: snapshot.ledgerState ?? 'absent',
    creatorAdminOnlyEdges: creatorAdminEdges.size, problems };
}

export async function inspectOwnerOnlyStore(client) {
  const snapshot = await readProvisioningSnapshot(client);
  const contract = evaluateProvisioningContract(snapshot);
  return { ok: contract.ok, ...snapshot, loginState: contract.loginState,
    creatorAdminOnlyEdges: contract.creatorAdminOnlyEdges ?? 0, problems: contract.problems };
}

async function setRolePassword(client, role, password) {
  requireInput(typeof password === 'string' && password.length >= 32, 'Generate a strong per-login password.');
  await client.query("SELECT set_config('ats.provision_secret', $1, true)", [password]);
  await client.query(`DO $provision$ BEGIN EXECUTE format('ALTER ROLE ${role} PASSWORD %L',
    current_setting('ats.provision_secret')); END $provision$;`);
  await client.query("SELECT set_config('ats.provision_secret', '', true)");
}

export function generatedLoginPasswords() {
  return { reader: randomBytes(36).toString('base64url'), operator: randomBytes(36).toString('base64url') };
}

async function readEvidenceCounts(client, snapshot) {
  const { rows: [installations] } = await client.query('SELECT count(*)::int AS n FROM installations');
  const counts = { installations: installations.n, ownerOnlyState: null, ownerOnlyObservation: null,
    observationDecision: null };
  if (snapshot.migrationState === 'applied') {
    const { rows: [state] } = await client.query('SELECT count(*)::int AS n FROM owner_only_pilot_state');
    const { rows: [observation] } = await client.query('SELECT count(*)::int AS n FROM owner_only_pilot_observation');
    counts.ownerOnlyState = state.n;
    counts.ownerOnlyObservation = observation.n;
  }
  if (snapshot.ledgerState === 'applied') {
    const { rows: [decision] } = await client.query('SELECT count(*)::int AS n FROM owner_only_pilot_observation_decision');
    counts.observationDecision = decision.n;
  }
  return counts;
}

export async function provisionOwnerOnlyStore(client, options) {
  const { migrationSql, expectedMigrationSha256, decisionMigrationSql, expectedDecisionMigrationSha256,
    expectedDatabase, readerPassword, operatorPassword } = options;
  requireInput(typeof migrationSql === 'string' && migrationSql.length > 0,
    'The canonical owner-only store migration file is required.');
  if (expectedMigrationSha256) {
    requireInput(sha256Hex(migrationSql) === expectedMigrationSha256.toLowerCase(),
      'The migration file does not match the expected canonical SHA-256.');
  }
  requireInput(typeof decisionMigrationSql === 'string' && decisionMigrationSql.length > 0,
    'The approved observation-decision ledger migration file is required.');
  if (expectedDecisionMigrationSha256) {
    requireInput(sha256Hex(decisionMigrationSql) === expectedDecisionMigrationSha256.toLowerCase(),
      'The ledger migration file does not match the expected SHA-256.');
  }
  requireInput(typeof readerPassword === 'string' && readerPassword.length >= 32,
    'reader password is required before provision.');
  requireInput(typeof operatorPassword === 'string' && operatorPassword.length >= 32,
    'operator password is required before provision.');
  requireInput(readerPassword !== operatorPassword, 'Use two distinct login passwords.');
  const body = transactionBody(migrationSql);
  const decisionBody = transactionBody(decisionMigrationSql);
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_xact_lock(87, 88) AS locked');
    requireInput(locked, 'A Skill 87 provisioning operation already holds the target lock.');
    const before = await readProvisioningSnapshot(client);
    if (expectedDatabase) requireInput(before.database === expectedDatabase,
      'Connected database does not match the required target.');
    requireInput(before.objects.installationsTable,
      'The existing canonical Skill 87 schema is missing (installations table not found).');
    requireInput(before.migrationState === 'absent',
      before.migrationState === 'applied'
        ? 'The owner-only store migration is already applied; use check or apply-ledger for the missing ledger migration.'
        : 'Partial owner-only store objects exist; inspect and repair before provisioning.');
    requireInput(before.ledgerState === 'absent',
      before.ledgerState === 'applied'
        ? 'The observation-decision ledger migration is already applied; use check, not apply.'
        : 'Partial observation-decision ledger objects exist; inspect and repair before provisioning.');
    for (const name of ALL_ROLES) {
      const attrs = before.roles[name];
      if (!attrs) continue;
      for (const field of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls']) {
        requireInput(attrs[field] === false, 'Existing role has a privileged attribute: ' + name + '.' + field);
      }
    }
    // Ordered installation: base owner-only store migration, then its ledger migration.
    await queryMulti(client, body);
    await queryMulti(client, decisionBody);
    await setRolePassword(client, ROLE_NAMES.readerLogin, readerPassword);
    await setRolePassword(client, ROLE_NAMES.operatorLogin, operatorPassword);
    // Also make apply a complete re-install after a safe-disable+rollback sequence.
    await client.query(`ALTER ROLE ${ROLE_NAMES.readerLogin} LOGIN`);
    await client.query(`ALTER ROLE ${ROLE_NAMES.operatorLogin} LOGIN`);
    const after = await readProvisioningSnapshot(client);
    const contract = evaluateProvisioningContract(after);
    requireInput(contract.ok, 'Role contract check failed: ' + contract.problems.slice(0, 8).join(', '));
    requireInput(contract.loginState === 'enabled', 'Provisioned logins are not enabled: ' + contract.loginState);
    requireInput(after.ledgerState === 'applied', 'The observation-decision ledger migration is not applied after provisioning.');
    await client.query('COMMIT');
    return { ok: true, action: 'apply', database: after.database, loginState: contract.loginState,
      migrationSha256: sha256Hex(migrationSql), decisionMigrationSha256: sha256Hex(decisionMigrationSql),
      ledgerState: after.ledgerState, before, after, problems: [] };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}


// Existing-installation preflight for a base-only (disabled-by-default) owner-only
// store: base migration applied, logins enabled, zero state/observation rows, ledger
// migration not yet applied. This is read-only and is the gate for apply-ledger.
export async function preflightLedgerUpgrade(client) {
  const snapshot = await readProvisioningSnapshot(client);
  const contract = evaluateProvisioningContract(snapshot);
  const problems = [...contract.problems];
  if (snapshot.migrationState !== 'applied') problems.push('base.migration_not_applied');
  if (snapshot.ledgerState === 'applied') problems.push('ledger.already_applied');
  if (snapshot.ledgerState === 'partial') problems.push('ledger.partial_migration');
  let evidence = null;
  if (snapshot.migrationState === 'applied') {
    evidence = await readEvidenceCounts(client, snapshot);
    if (evidence.ownerOnlyState !== 0) problems.push('existing.state_rows_not_empty');
    if (evidence.ownerOnlyObservation !== 0) problems.push('existing.observation_rows_not_empty');
  }
  if (contract.loginState !== 'enabled') problems.push('login.not_enabled');
  return { ok: problems.length === 0, ready: problems.length === 0,
    migrationState: snapshot.migrationState, ledgerState: snapshot.ledgerState,
    loginState: contract.loginState,
    stateRows: evidence ? evidence.ownerOnlyState : null,
    observationRows: evidence ? evidence.ownerOnlyObservation : null,
    installations: evidence ? evidence.installations : null,
    creatorAdminOnlyEdges: contract.creatorAdminOnlyEdges ?? 0,
    problems, nextAction: problems.length === 0 ? 'apply-ledger' : null };
}

// Ordered ledger-only migration for an existing base-only installation: after the
// read-only preflight proves the disabled-by-default state, apply ONLY the approved
// observation-decision ledger migration. No password, role, PUBLIC or grant is changed
// outside the canonical ledger migration's own narrowly scoped operator SELECT+INSERT.
export async function applyLedgerUpgrade(client, options) {
  const { decisionMigrationSql, expectedDecisionMigrationSha256, expectedDatabase } = options;
  requireInput(typeof decisionMigrationSql === 'string' && decisionMigrationSql.length > 0,
    'The approved observation-decision ledger migration file is required.');
  if (expectedDecisionMigrationSha256) {
    requireInput(sha256Hex(decisionMigrationSql) === expectedDecisionMigrationSha256.toLowerCase(),
      'The ledger migration file does not match the expected SHA-256.');
  }
  const decisionBody = transactionBody(decisionMigrationSql);
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_xact_lock(87, 88) AS locked');
    requireInput(locked, 'A Skill 87 provisioning operation already holds the target lock.');
    const before = await readProvisioningSnapshot(client);
    if (expectedDatabase) requireInput(before.database === expectedDatabase,
      'Connected database does not match the required target.');
    const contract = evaluateProvisioningContract(before);
    const problems = [...contract.problems];
    if (before.migrationState !== 'applied') problems.push('base.migration_not_applied');
    if (before.ledgerState === 'applied') problems.push('ledger.already_applied');
    if (before.ledgerState === 'partial') problems.push('ledger.partial_migration');
    if (contract.loginState !== 'enabled') problems.push('login.not_enabled');
    const evidenceBefore = before.migrationState === 'applied' ? await readEvidenceCounts(client, before) : null;
    if (evidenceBefore) {
      if (evidenceBefore.ownerOnlyState !== 0) problems.push('existing.state_rows_not_empty');
      if (evidenceBefore.ownerOnlyObservation !== 0) problems.push('existing.observation_rows_not_empty');
    }
    requireInput(problems.length === 0,
      'Existing-installation preflight blocked ledger upgrade: ' + problems.slice(0, 8).join(', '));
    await queryMulti(client, decisionBody);
    const after = await readProvisioningSnapshot(client);
    const afterContract = evaluateProvisioningContract(after);
    requireInput(after.ledgerState === 'applied', 'The ledger migration did not apply.');
    requireInput(afterContract.ok, 'Post-ledger role contract check failed: ' + afterContract.problems.slice(0, 8).join(', '));
    requireInput(afterContract.loginState === 'enabled', 'Logins are not enabled after ledger migration.');
    const evidenceAfter = await readEvidenceCounts(client, after);
    requireInput(evidenceAfter.ownerOnlyState === evidenceBefore.ownerOnlyState &&
      evidenceAfter.ownerOnlyObservation === evidenceBefore.ownerOnlyObservation &&
      evidenceAfter.installations === evidenceBefore.installations,
      'Ledger upgrade changed evidence counts.');
    await client.query('COMMIT');
    return { ok: true, action: 'apply-ledger', database: after.database,
      decisionMigrationSha256: sha256Hex(decisionMigrationSql),
      migrationOrder: ['owner_only_store(existing)', 'observation_decision(applied)'],
      ledgerState: after.ledgerState, loginState: afterContract.loginState,
      creatorAdminOnlyEdges: afterContract.creatorAdminOnlyEdges ?? 0,
      evidenceBefore, evidenceAfter,
      preflight: { stateRows: evidenceBefore.ownerOnlyState,
        observationRows: evidenceBefore.ownerOnlyObservation,
        installations: evidenceBefore.installations, disabledByDefault: true },
      problems: [] };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function setOwnerOnlyStoreEnabled(client, enabled, options = {}) {
  requireInput(typeof enabled === 'boolean', 'enabled must be a boolean.');
  const { reason = '' } = options;
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_xact_lock(87, 88) AS locked');
    requireInput(locked, 'A Skill 87 provisioning operation already holds the target lock.');
    const before = await readProvisioningSnapshot(client);
    requireInput(before.migrationState === 'applied', 'The owner-only store migration is not applied.');
    const beforeContract = evaluateProvisioningContract(before);
    requireInput(beforeContract.ok, 'Refusing to change login state: ' + beforeContract.problems.slice(0, 8).join(', '));
    const evidenceBefore = await readEvidenceCounts(client, before);
    if (beforeContract.loginState === (enabled ? 'enabled' : 'disabled')) {
      await client.query('COMMIT');
      return { ok: true, action: enabled ? 'enable' : 'disable', changed: false,
        loginState: beforeContract.loginState, database: before.database, reason,
        evidenceBefore, evidenceAfter: evidenceBefore, evidencePreserved: true };
    }
    requireInput(beforeContract.loginState !== 'mixed', 'Login state is mixed; repair before changing it.');
    if (!enabled) {
      await client.query(`ALTER ROLE ${ROLE_NAMES.readerLogin} NOLOGIN`);
      await client.query(`ALTER ROLE ${ROLE_NAMES.operatorLogin} NOLOGIN`);
      await client.query(`REVOKE CONNECT ON DATABASE "${before.database.replaceAll('"', '""')}" FROM ${ROLE_NAMES.readerLogin}, ${ROLE_NAMES.operatorLogin}`);
    } else {
      await client.query(`GRANT CONNECT ON DATABASE "${before.database.replaceAll('"', '""')}" TO ${ROLE_NAMES.readerLogin}, ${ROLE_NAMES.operatorLogin}`);
      await client.query(`ALTER ROLE ${ROLE_NAMES.readerLogin} LOGIN`);
      await client.query(`ALTER ROLE ${ROLE_NAMES.operatorLogin} LOGIN`);
    }
    const after = await readProvisioningSnapshot(client);
    const afterContract = evaluateProvisioningContract(after);
    requireInput(afterContract.ok, 'Login-state contract check failed: ' + afterContract.problems.slice(0, 8).join(', '));
    const evidenceAfter = await readEvidenceCounts(client, after);
    requireInput(JSON.stringify(evidenceBefore) === JSON.stringify(evidenceAfter),
      'Login-state change altered evidence counts; refusing.');
    await client.query('COMMIT');
    return { ok: true, action: enabled ? 'enable' : 'disable', changed: true,
      loginState: afterContract.loginState, database: after.database, reason,
      evidenceBefore, evidenceAfter, evidencePreserved: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function rollbackOwnerOnlyStore(client, options) {
  const { rollbackSql, expectedRollbackSha256, decisionRollbackSql, expectedDecisionRollbackSha256 } = options;
  requireInput(typeof rollbackSql === 'string' && rollbackSql.length > 0, 'The canonical rollback file is required.');
  if (expectedRollbackSha256) {
    requireInput(sha256Hex(rollbackSql) === expectedRollbackSha256.toLowerCase(),
      'The rollback file does not match the expected canonical SHA-256.');
  }
  if (expectedDecisionRollbackSha256) {
    requireInput(typeof decisionRollbackSql === 'string' && decisionRollbackSql.length > 0,
      'The ledger rollback file is required for its pinned SHA-256 check.');
    requireInput(sha256Hex(decisionRollbackSql) === expectedDecisionRollbackSha256.toLowerCase(),
      'The ledger rollback file does not match the expected SHA-256.');
  }
  const body = transactionBody(rollbackSql);
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_xact_lock(87, 88) AS locked');
    requireInput(locked, 'A Skill 87 provisioning operation already holds the target lock.');
    const before = await readProvisioningSnapshot(client);
    requireInput(before.migrationState === 'applied', 'The owner-only store migration is not applied.');
    const beforeContract = evaluateProvisioningContract(before);
    requireInput(beforeContract.ok, 'Refusing rollback: ' + beforeContract.problems.slice(0, 8).join(', '));
    const evidenceBefore = await readEvidenceCounts(client, before);

    // Safe disable FIRST and preserve evidence: stop new logins/connections, confirm row
    // counts are unchanged, and only then run the destructive reverse-order teardown.
    await client.query(`ALTER ROLE ${ROLE_NAMES.readerLogin} NOLOGIN`);
    await client.query(`ALTER ROLE ${ROLE_NAMES.operatorLogin} NOLOGIN`);
    const databaseSql = before.database.replaceAll('"', '""');
    await client.query(`REVOKE CONNECT ON DATABASE "${databaseSql}" FROM ${ROLE_NAMES.readerLogin}, ${ROLE_NAMES.operatorLogin}`);
    const afterDisable = await readProvisioningSnapshot(client);
    const afterDisableContract = evaluateProvisioningContract(afterDisable);
    requireInput(afterDisableContract.ok && afterDisableContract.loginState === 'disabled',
      'Refusing rollback: safe disable did not reach a valid disabled state.');
    const evidenceAfterDisable = await readEvidenceCounts(client, afterDisable);
    requireInput(JSON.stringify(evidenceBefore) === JSON.stringify(evidenceAfterDisable),
      'Safe disable changed evidence counts; refusing rollback.');

    // Reverse order: the decision ledger (FK -> state) must be rolled back before the base.
    let ledgerRolledBack = false;
    if (before.ledgerState === 'applied') {
      requireInput(typeof decisionRollbackSql === 'string' && decisionRollbackSql.length > 0,
        'The ledger migration is present; the approved ledger rollback file is required.');
      const decisionBody = transactionBody(decisionRollbackSql);
      await queryMulti(client, decisionBody);
      ledgerRolledBack = true;
    }
    await queryMulti(client, body);

    const after = await readProvisioningSnapshot(client);
    const { rows: [{ count: installationsAfter }] } = await client.query('SELECT count(*)::int AS count FROM installations');
    const problems = [];
    if (after.migrationState !== 'absent') problems.push('migration.rollback_incomplete');
    if (after.ledgerState !== 'absent') problems.push('ledger.rollback_incomplete');
    if (after.objects.installationsTable !== true) problems.push('base.installations_missing');
    if (evidenceBefore.installations !== installationsAfter) problems.push('base.installations_count_changed');
    requireInput(problems.length === 0, 'Rollback check failed: ' + problems.join(', '));
    await client.query('COMMIT');
    return { ok: true, action: 'rollback', database: after.database,
      rollbackSha256: sha256Hex(rollbackSql),
      decisionRollbackSha256: ledgerRolledBack ? sha256Hex(decisionRollbackSql) : null,
      ledgerMigrationWasApplied: before.ledgerState === 'applied',
      rollbackOrder: ledgerRolledBack ? ['observation_decision', 'owner_only_store'] : ['owner_only_store'],
      safeDisable: true, evidencePreservedBeforeRollback: true,
      evidenceBefore, evidenceAfterDisable, installationsBefore: evidenceBefore.installations,
      installationsAfter, migrationStateAfter: after.migrationState, ledgerStateAfter: after.ledgerState,
      problems: [] };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function ownerOnlyFile(file, label) {
  requireInput(typeof file === 'string' && isAbsolute(file), `Use an absolute path for ${label}.`);
  const directory = await stat(dirname(file));
  requireInput(directory.isDirectory() && directory.uid === process.getuid() && !(directory.mode & 0o077),
    `${label} must be inside an owner-only directory.`);
  return file;
}

async function readOwnerOnlyUrl(file) {
  const path = await ownerOnlyFile(file, 'the admin URL file');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    requireInput(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077) && info.size > 0 && info.size <= 8192,
      'Use an owner-only file with one direct database admin URL.');
    return new URL((await handle.readFile('utf8')).trim());
  } finally {
    await handle.close();
  }
}

export function loginUrl(host, database, role, password) {
  const url = new URL('postgresql://x');
  url.username = role; url.password = password; url.hostname = host;
  url.pathname = '/' + database;
  return url.href;
}

// The operator Python requires an explicit verify-full URL plus an expected target
// (host:port/dbname). The reader URL stays bare: the Vercel runtime adds its own TLS
// config and rejects ssl query parameters.
export function operatorLoginUrl(host, port, database, role, password, caFile) {
  const url = new URL(loginUrl(host, database, role, password));
  if (Number(port) && Number(port) !== 5432) url.port = String(port);
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.set('sslrootcert', caFile);
  return url.href;
}

export function operatorExpectedTarget(host, port, database) {
  return `${host}:${Number(port) || 5432}/${database}`;
}

async function operatorCaFile(file) {
  requireInput(typeof file === 'string' && isAbsolute(file),
    '--operator-ca-file must be an absolute path to the approved Neon CA certificate.');
  const data = await readFile(file);
  requireInput(data.includes(Buffer.from('-----BEGIN CERTIFICATE-----')),
    '--operator-ca-file must be a PEM certificate file.');
  return { path: file, sha256: sha256Hex(data) };
}

async function closeMaybe(client) { await client.end().catch(() => {}); }

function usage() {
  return [
    'Usage: node central/tools/provision-owner-only-store.mjs <check|apply|apply-ledger|disable|enable|rollback>',
    '  --admin-url-file FILE --expect-host HOST --expect-database NAME',
    '  [--migration-file FILE] [--expect-migration-sha256 HEX]',
    '  [--decision-migration-file FILE] [--expect-decision-migration-sha256 HEX]',
    '  [--rollback-file FILE] [--expect-rollback-sha256 HEX]',
    '  [--decision-rollback-file FILE] [--expect-decision-rollback-sha256 HEX]',
    '  [--reader-url-file FILE] [--operator-url-file FILE] [--pooled-host HOST]',
    '  [--operator-ca-file FILE] [--operator-ca-sha256 HEX] [--operator-expected-target HOST:PORT/DB]',
    '  [--reason TEXT] [--apply]',
    '',
    'check is read-only. apply/disable/enable/rollback need --apply; without it they print the plan.',
  ].join('\n');
}

async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  if (!command || !['check', 'apply', 'apply-ledger', 'disable', 'enable', 'rollback'].includes(command)) {
    console.error(usage()); return 2;
  }
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), strict: true, allowPositionals: false, options: {
      'admin-url-file': { type: 'string' }, 'expect-host': { type: 'string' },
      'expect-database': { type: 'string' }, 'migration-file': { type: 'string' },
      'expect-migration-sha256': { type: 'string' }, 'rollback-file': { type: 'string' },
      'expect-rollback-sha256': { type: 'string' }, 'reader-url-file': { type: 'string' },
      'operator-url-file': { type: 'string' }, 'pooled-host': { type: 'string' },
      'decision-migration-file': { type: 'string' }, 'expect-decision-migration-sha256': { type: 'string' },
      'decision-rollback-file': { type: 'string' }, 'expect-decision-rollback-sha256': { type: 'string' },
      'operator-ca-file': { type: 'string' }, 'operator-ca-sha256': { type: 'string' },
      'operator-expected-target': { type: 'string' },
      reason: { type: 'string' }, apply: { type: 'boolean', default: false },
    } });
  } catch (error) {
    console.error(String(error.message || error)); console.error(usage()); return 2;
  }
  const a = parsed.values;
  try {
    requireInput(a['admin-url-file'] && a['expect-host'] && a['expect-database'],
      '--admin-url-file, --expect-host and --expect-database are required.');
    const adminUrl = await readOwnerOnlyUrl(a['admin-url-file']);
    requireInput(['postgresql:', 'postgres:'].includes(adminUrl.protocol) && adminUrl.username && adminUrl.password &&
      adminUrl.hostname === a['expect-host'] && decodeURIComponent(adminUrl.pathname.slice(1)) === a['expect-database'],
      'The admin URL must match the pinned host and database.');
    const client = new pg.Client({ host: adminUrl.hostname, port: Number(adminUrl.port) || 5432,
      database: a['expect-database'], user: decodeURIComponent(adminUrl.username),
      password: decodeURIComponent(adminUrl.password),
      ssl: { rejectUnauthorized: true, servername: adminUrl.hostname }, sslnegotiation: 'postgres',
      enableChannelBinding: true, options: '-c search_path=pg_catalog', application_name: 'ats-owner-only-provision',
      connectionTimeoutMillis: 20000 });
    client.on('error', () => {});
    await client.connect();
    try {
      if (command === 'check') {
        const state = await inspectOwnerOnlyStore(client);
        console.log(JSON.stringify(state, null, 2));
        return state.ok ? 0 : 2;
      }
      if (command === 'apply-ledger') {
        const decisionMigrationSql = await readFile(
          a['decision-migration-file'] || DEFAULT_DECISION_MIGRATION_FILE, 'utf8');
        const decisionSha = sha256Hex(decisionMigrationSql);
        if (a['expect-decision-migration-sha256']) {
          requireInput(decisionSha === a['expect-decision-migration-sha256'].toLowerCase(),
            'The ledger migration file does not match the expected SHA-256.');
        }
        if (!a.apply) {
          const preflight = await preflightLedgerUpgrade(client);
          console.log(JSON.stringify({ action: 'apply-ledger', applyRequired: true,
            decisionMigrationSha256: decisionSha, preflight }, null, 2));
          return preflight.ok ? 0 : 2;
        }
        const result = await applyLedgerUpgrade(client, { decisionMigrationSql,
          expectedDecisionMigrationSha256: a['expect-decision-migration-sha256'],
          expectedDatabase: a['expect-database'] });
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      if (command === 'apply') {
        requireInput(a['reader-url-file'] && a['operator-url-file'],
          '--reader-url-file and --operator-url-file are required for apply.');
        await ownerOnlyFile(a['reader-url-file'], 'reader URL file');
        await ownerOnlyFile(a['operator-url-file'], 'operator URL file');
        requireInput(!(await lstat(a['reader-url-file']).then(() => true, () => false)) &&
          !(await lstat(a['operator-url-file']).then(() => true, () => false)),
          'Choose new credential file names; both must not already exist.');
        const migrationSql = await readFile(a['migration-file'] || DEFAULT_MIGRATION_FILE, 'utf8');
        const decisionMigrationSql = await readFile(
          a['decision-migration-file'] || DEFAULT_DECISION_MIGRATION_FILE, 'utf8');
        requireInput(a['operator-ca-file'],
          '--operator-ca-file is required: the operator Python needs a verify-full CA-pinned URL.');
        const ca = await operatorCaFile(a['operator-ca-file']);
        if (a['operator-ca-sha256']) {
          requireInput(ca.sha256 === a['operator-ca-sha256'].toLowerCase(),
            '--operator-ca-sha256 does not match --operator-ca-file.');
        }
        const operatorPort = Number(adminUrl.port) || 5432;
        const expectedTarget = operatorExpectedTarget(a['expect-host'], operatorPort, a['expect-database']);
        requireInput(a['operator-expected-target'] === expectedTarget,
          '--operator-expected-target must equal ' + expectedTarget);
        if (!a.apply) {
          const state = await inspectOwnerOnlyStore(client);
          console.log(JSON.stringify({ action: 'apply',
            wouldApply: state.migrationState === 'absent' && state.ledgerState === 'absent',
            migrationSha256: sha256Hex(migrationSql), decisionMigrationSha256: sha256Hex(decisionMigrationSql),
            operatorExpectedTarget: expectedTarget, operatorCaSha256: ca.sha256, state, applyRequired: true }, null, 2));
          return 0;
        }
        const passwords = generatedLoginPasswords();
        const readerHost = a['pooled-host'] || a['expect-host'];
        // Reader stays a bare pooled DSN: src/lib/core.ts adds TLS and rejects query options.
        const readerUrl = loginUrl(readerHost, a['expect-database'], ROLE_NAMES.readerLogin, passwords.reader);
        const operatorUrl = operatorLoginUrl(a['expect-host'], operatorPort, a['expect-database'],
          ROLE_NAMES.operatorLogin, passwords.operator, ca.path);
        const pending = [{ path: a['reader-url-file'] + '.pending', url: readerUrl },
          { path: a['operator-url-file'] + '.pending', url: operatorUrl }];
        for (const item of pending) {
          requireInput(!(await lstat(item.path).then(() => true, () => false)), 'A pending credential file already exists.');
          const handle = await open(item.path, 'wx', 0o600);
          try { await handle.writeFile(item.url + '\n', 'utf8'); await handle.sync(); } finally { await handle.close(); }
        }
        try {
          const result = await provisionOwnerOnlyStore(client, { migrationSql,
            expectedMigrationSha256: a['expect-migration-sha256'],
            decisionMigrationSql, expectedDecisionMigrationSha256: a['expect-decision-migration-sha256'],
            expectedDatabase: a['expect-database'],
            readerPassword: passwords.reader, operatorPassword: passwords.operator });
          await link(pending[0].path, a['reader-url-file']); await unlink(pending[0].path);
          await link(pending[1].path, a['operator-url-file']); await unlink(pending[1].path);
          console.log(JSON.stringify({ ...result, credentialFiles: [a['reader-url-file'], a['operator-url-file']],
            operatorExpectedTarget: expectedTarget,
            operatorTls: { sslmode: 'verify-full', sslrootcertSha256: ca.sha256, sslrootcertPath: ca.path },
            secretsPrinted: false }, null, 2));
          return 0;
        } catch (error) {
          for (const item of pending) await unlink(item.path).catch(() => {});
          throw error;
        }
      }
      if (command === 'disable' || command === 'enable') {
        if (!a.apply) {
          const state = await inspectOwnerOnlyStore(client);
          console.log(JSON.stringify({ action: command, applyRequired: true, state }, null, 2));
          return 0;
        }
        const result = await setOwnerOnlyStoreEnabled(client, command === 'enable', { reason: a.reason || '' });
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      if (command === 'rollback') {
        if (!a.apply) {
          const state = await inspectOwnerOnlyStore(client);
          console.log(JSON.stringify({ action: 'rollback', applyRequired: true, state }, null, 2));
          return 0;
        }
        const rollbackSql = await readFile(a['rollback-file'] || DEFAULT_ROLLBACK_FILE, 'utf8');
        const decisionRollbackSql = await readFile(
          a['decision-rollback-file'] || DEFAULT_DECISION_ROLLBACK_FILE, 'utf8');
        const result = await rollbackOwnerOnlyStore(client, { rollbackSql,
          expectedRollbackSha256: a['expect-rollback-sha256'], decisionRollbackSql,
          expectedDecisionRollbackSha256: a['expect-decision-rollback-sha256'] });
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      return 2;
    } finally {
      await closeMaybe(client);
    }
  } catch (error) {
    console.error(error instanceof Refused ? error.message : 'Owner-only store provisioning stopped; no secret is shown.');
    if (!(error instanceof Refused) && /^[0-9A-Z]{5}$/.test(error?.code || '')) console.error('SQLSTATE', error.code);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.umask(0o077);
  main().then(code => { if (code) process.exitCode = code; });
}
