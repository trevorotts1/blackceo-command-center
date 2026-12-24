// Trusted operator command for a new, dedicated Neon project and database.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import pg from 'pg';

const runtimeRole = 'ats_runtime_login';
const runtimeGroup = 'ats_runtime';

class Refused extends Error {}

function requireInput(condition, message) {
  if (!condition) throw new Refused(message);
}

async function secretPath(input, projectPrivate) {
  requireInput(isAbsolute(input), 'Use absolute paths for both private URL files.');
  const directory = await realpath(dirname(input));
  const difference = relative(projectPrivate, directory);
  requireInput(!isAbsolute(difference) && difference.split('/')[0] !== '..',
    'Place both URL files under the portable project private directory.');
  const info = await stat(directory);
  requireInput(info.uid === process.getuid() && !(info.mode & 0o077), 'Use an owner-only directory for both URL files.');
  return join(directory, basename(input));
}

async function readAdminUrl(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    requireInput(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077) && info.size > 0 && info.size <= 8192,
      'Use an owner-only file with one direct Neon admin URL.');
    return new URL((await file.readFile('utf8')).trim());
  } finally {
    await file.close();
  }
}

async function absent(path) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return true;
  }
}

async function transactionBody(file) {
  const script = await readFile(new URL(file, import.meta.url), 'utf8');
  const match = /^(?:[ \t]*(?:--[^\r\n]*)?\r?\n)*BEGIN;[ \t]*\r?\n([\s\S]+)\r?\nCOMMIT;\s*$/u.exec(script);
  requireInput(match && !/^\s*(?:BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|END|ABORT|PREPARE\s+TRANSACTION)\b/imu.test(match[1]),
    'Review the transaction boundaries of schema.sql and runtime-grants.sql.');
  return match[1];
}

async function checkEmpty(client, database, adminUser) {
  const { rows: [target] } = await client.query(`
    SELECT current_database() AS db, current_user AS db_user,
      pg_get_userbyid(d.datdba) = current_user AS owns_db,
      r.rolcreaterole AS can_create_role,
      has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_schema_objects,
      NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema') AND nspname !~ '^pg_') AND
      -- Neon seeds cloud_admin defaults for its non-login management role.
      -- They apply only to future objects created by cloud_admin, never the owner here.
      NOT EXISTS (
        SELECT FROM pg_depend dep
        WHERE dep.refclassid = 'pg_namespace'::regclass AND dep.refobjid = 'public'::regnamespace
        AND NOT EXISTS (
          SELECT FROM pg_default_acl acl
          JOIN pg_roles admin ON admin.oid = acl.defaclrole
          WHERE dep.classid = 'pg_default_acl'::regclass AND dep.objid = acl.oid
            AND dep.deptype = 'a' AND acl.defaclnamespace = dep.refobjid
            AND acl.defaclobjtype IN ('r', 'S') AND admin.rolname = 'cloud_admin' AND admin.rolname <> current_user
            AND NOT EXISTS (
              SELECT FROM aclexplode(acl.defaclacl) x
              LEFT JOIN pg_roles recipient ON recipient.oid = x.grantee
              WHERE x.grantor <> admin.oid OR (acl.defaclobjtype = 'S' AND x.privilege_type NOT IN ('SELECT','UPDATE','USAGE'))
                OR (acl.defaclobjtype = 'r' AND x.privilege_type NOT IN ('INSERT','SELECT','UPDATE','DELETE','TRUNCATE','MAINTAIN'))
                OR recipient.rolname IS DISTINCT FROM 'neon_superuser'
                OR recipient.rolcanlogin
            )
        )
      ) AND
      NOT EXISTS (SELECT FROM pg_extension WHERE extname <> 'plpgsql') AND
      NOT EXISTS (SELECT FROM pg_event_trigger) AND NOT EXISTS (SELECT FROM pg_publication) AND
      NOT EXISTS (SELECT FROM pg_foreign_server) AS empty_db,
      NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ($1, $2)) AS roles_unused
    FROM pg_database d JOIN pg_roles r ON r.rolname = current_user
    WHERE d.datname = current_database()`, [runtimeGroup, runtimeRole]);
  requireInput(target?.db === database && target?.db_user === adminUser && target.owns_db && target.can_create_role &&
    target.can_create_schema_objects && target.empty_db && target.roles_unused,
  'Use the database owner on an empty, dedicated Neon database with both Skill 87 roles unused.');
}

async function checkRuntime(client, database) {
  const { rows: [role] } = await client.query(`
    SELECT rolinherit AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS restricted,
      pg_has_role(rolname, 'ats_runtime', 'USAGE') AND NOT pg_has_role(rolname, 'neon_superuser', 'MEMBER') AS membership,
      has_database_privilege(rolname, $2::text, 'CONNECT') AND NOT has_database_privilege(rolname, $2::text, 'CREATE') AND
      NOT has_database_privilege(rolname, $2::text, 'TEMPORARY') AS db_grants,
      has_schema_privilege(rolname, 'public', 'USAGE') AND NOT has_schema_privilege(rolname, 'public', 'CREATE') AS schema_grants,
      has_table_privilege(rolname, 'public.installations', 'SELECT') AND
      NOT has_table_privilege(rolname, 'public.installations', 'INSERT, UPDATE, DELETE') AND
      has_table_privilege(rolname, 'public.guide_libraries', 'SELECT') AND
      has_table_privilege(rolname, 'public.guide_sidecars', 'SELECT') AND
      NOT has_table_privilege(rolname, 'public.guide_libraries', 'INSERT, UPDATE, DELETE') AND
      NOT has_table_privilege(rolname, 'public.guide_sidecars', 'INSERT, UPDATE, DELETE') AS operator_tables
    FROM pg_roles WHERE rolname = $1`, [runtimeRole, database]);
  requireInput(role?.restricted && role.membership && role.db_grants && role.schema_grants && role.operator_tables,
    'The runtime role grants differ from the Skill 87 policy.');
}

async function bootstrap() {
  const [mode, adminFile, directHost, pooledHost, database, runtimeFile, ...extra] = process.argv.slice(2);
  requireInput(mode === '--apply' && adminFile && directHost && pooledHost && database && runtimeFile && !extra.length,
    'Usage: bootstrap-neon.mjs --apply ADMIN_URL_FILE DIRECT_HOST POOLED_HOST DATABASE RUNTIME_URL_FILE');
  const endpoint = /^(ep-[a-z0-9-]+)(\.(?:[a-z0-9-]+\.)+neon\.tech)$/u.exec(directHost);
  requireInput(endpoint && !endpoint[1].endsWith('-pooler') && `${endpoint[1]}-pooler${endpoint[2]}` === pooledHost &&
    /^[a-z_][a-z0-9_-]{0,62}$/u.test(database), 'Confirm the exact Neon direct and pooled endpoint names and database.');
  const project = await realpath(process.env.ROOT || '.');
  requireInput((await stat(project)).dev !== (await stat('/')).dev, 'Source portable.sh from the portable project.');
  const projectPrivate = await realpath(join(project, 'private'));
  const adminPath = await secretPath(adminFile, projectPrivate);
  const runtimePath = await secretPath(runtimeFile, projectPrivate);
  const pendingPath = `${runtimePath}.pending`;
  requireInput(!/^\.env(?:\.|$)/iu.test(basename(runtimePath)), 'Choose a dedicated private URL file instead of an environment file.');
  requireInput(await absent(runtimePath) && await absent(pendingPath) && runtimePath !== adminPath,
    'Choose a new runtime file name and resolve any pending credential first.');

  const admin = await readAdminUrl(adminPath);
  const adminUser = decodeURIComponent(admin.username);
  const adminPassword = decodeURIComponent(admin.password);
  const tlsOptions = { sslmode: ['require', 'verify-full'], channel_binding: ['require', 'prefer'] };
  requireInput(['postgresql:', 'postgres:'].includes(admin.protocol) && admin.hostname === directHost &&
    (!admin.port || admin.port === '5432') && admin.pathname === `/${database}` && !admin.hash && adminUser && adminPassword &&
    adminUser !== runtimeRole && adminUser !== runtimeGroup && [...admin.searchParams].every(([name, value]) =>
      Object.hasOwn(tlsOptions, name) && admin.searchParams.getAll(name).length === 1 && tlsOptions[name].includes(value)),
  'The private admin URL must match the confirmed direct endpoint and database.');

  const [schema, grants] = await Promise.all([transactionBody('../schema.sql'), transactionBody('../runtime-grants.sql')]);
  const password = randomBytes(36).toString('base64url');
  const runtime = new URL(`postgresql://${runtimeRole}:${password}@${pooledHost}/${database}`);
  const client = new pg.Client({ host: directHost, port: 5432, database, user: adminUser, password: adminPassword,
    ssl: { rejectUnauthorized: true, servername: directHost }, sslnegotiation: 'postgres', enableChannelBinding: true,
    options: '-c search_path=pg_catalog', application_name: 'ats-neon-bootstrap', connectionTimeoutMillis: 20_000 });
  let connected = false;
  let pendingCreated = false;
  let commitSent = false;
  let committed = false;
  client.on('error', () => {});
  try {
    await client.connect();
    connected = true;
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '30s'; SET LOCAL lock_timeout = '5s'");
    const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_xact_lock(87, 87) AS locked');
    requireInput(locked, 'A Skill 87 bootstrap already holds the target lock.');
    await checkEmpty(client, database, adminUser);
    const file = await open(pendingPath, 'wx', 0o600);
    pendingCreated = true;
    try {
      await file.writeFile(`${runtime.href}\n`, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await client.query('SET LOCAL search_path TO public');
    await client.query(schema);
    await client.query(grants);
    // Neon requires a new role password over TLS, not a precomputed verifier.
    // Keep it in a transaction-local parameter, outside client query text.
    await client.query("SELECT set_config('ats.bootstrap_secret', $1, true)", [password]);
    await client.query(`DO $provision$
      BEGIN
        EXECUTE format('CREATE ROLE ${runtimeRole} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
          current_setting('ats.bootstrap_secret'));
      END
    $provision$;
    RESET ats.bootstrap_secret;
    GRANT ${runtimeGroup} TO ${runtimeRole};
      REVOKE CONNECT, TEMPORARY ON DATABASE "${database}" FROM PUBLIC;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT CONNECT ON DATABASE "${database}" TO ${runtimeRole};`);
    await checkRuntime(client, database);
    commitSent = true;
    const result = await client.query('COMMIT');
    requireInput(result.command === 'COMMIT', 'Commit result is uncertain.');
    committed = true;
    await link(pendingPath, runtimePath);
    await unlink(pendingPath);
  } catch (error) {
    if (commitSent && !committed) {
      const state = /^[0-9A-Z]{5}$/.test(error?.code) ? error.code : 'unknown';
      const condition = error instanceof Refused ? 'non-commit response' :
        /connection terminated|closed|timeout/i.test(error?.message ?? '') ? 'connection lost' :
        /neon/i.test(error?.message ?? '') ? 'provider rejected' : 'database failure';
      console.error('Commit diagnostic', state, condition);
    }
    if (commitSent) throw new Refused(committed
      ? 'Database initialized. Recover the private pending runtime URL file without rerunning bootstrap.'
      : 'Commit result uncertain. Retain the pending file and verify the database state with the owner before retrying.');
    if (connected) await client.query('ROLLBACK').catch(() => {});
    if (pendingCreated) await unlink(pendingPath).catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

process.umask(0o077);
bootstrap().then(() => {
  console.log('Dedicated Neon schema initialized. Private pooled runtime URL written.');
}).catch((error) => {
  console.error(error instanceof Refused ? error.message : 'Neon bootstrap stopped. Review private inputs and target prerequisites.');
  if (!(error instanceof Refused) && /^[0-9A-Z]{5}$/.test(error?.code)) console.error('SQLSTATE', error.code);
  process.exitCode = 1;
});
