import {PGlite} from '@electric-sql/pglite'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'

const migrationPath = process.argv[2]
const rollbackPath = process.argv[3]
const statePath = process.argv[4]
const metaPath = process.argv[5]
const stateBytes = readFileSync(statePath)
const state = JSON.parse(stateBytes.toString('utf8'))
const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
const scope = state.authorization.scope
const installationId = scope.installationId
const epoch = scope.installationEpoch
const release = scope.activeReleaseDigest
const hex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
let failures = 0
const want = (cond, label) => { if (!cond) { failures++; console.log('FAIL:', label) } else console.log('PASS:', label) }

const db = new PGlite()
try {
  await db.exec(`CREATE TABLE installations (
    id text PRIMARY KEY, scope jsonb NOT NULL, business text NOT NULL, owner_hash text NOT NULL,
    release_hash text NOT NULL, media_hash text NOT NULL, key_box text NOT NULL, key_hash text UNIQUE NOT NULL,
    epoch bigint NOT NULL DEFAULT 1, active boolean NOT NULL DEFAULT true,
    CHECK(id=scope->>'installationId' AND scope ?& ARRAY['installationId','tenantId','companyId','locationId','workspaceId','origin','permissionRevision'])
  );
  CREATE UNIQUE INDEX one_cc ON installations ((scope->>'origin'));
  CREATE UNIQUE INDEX one_tenant ON installations ((scope->>'tenantId'));
  CREATE UNIQUE INDEX one_location ON installations ((scope->>'locationId'));`)
  const fullScope = {
    installationId, tenantId: scope.tenantId, companyId: scope.companyId,
    locationId: scope.locationId, workspaceId: scope.workspaceId,
    origin: scope.commandOrigin, permissionRevision: scope.permissionRevision,
  }
  await db.query(`INSERT INTO installations
    (id, scope, business, owner_hash, release_hash, media_hash, key_box, key_hash, epoch, active)
    VALUES ($1,$2,'Synthetic Co',$3,$4,'','',$5,$6,true)`,
    [installationId, JSON.stringify(fullScope), 'owner-hash-synthetic', release, 'key-hash-' + installationId, epoch])
  console.log('setup: installations row created')

  const mig = readFileSync(migrationPath, 'utf8')
  await db.exec(mig)
  console.log('PASS: migration applied')
  const reg = await db.query("SELECT to_regclass('public.owner_only_pilot_state') AS state, to_regclass('public.owner_only_pilot_observation') AS obs, to_regclass('public.owner_only_pilot_runtime_v1') AS vw, to_regprocedure('public.owner_only_pilot_runtime_read(text,bigint,text)') AS fn")
  want(reg.rows[0].state && reg.rows[0].obs && reg.rows[0].vw && reg.rows[0].fn, 'all migration objects exist')
  const roles = await db.query("SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('ats_owner_only_reader','ats_owner_only_login') ORDER BY 1")
  want(roles.rows.length === 2, 'ats reader/login roles exist')
  const grants = await db.query("SELECT has_function_privilege('ats_owner_only_login','owner_only_pilot_runtime_read(text,bigint,text)','EXECUTE') AS ok")
  want(grants.rows[0].ok === true, 'login has EXECUTE on reader function')
  const noViewGrant = await db.query("SELECT has_table_privilege('ats_owner_only_login','owner_only_pilot_runtime_v1','SELECT') AS ok")
  want(noViewGrant.rows[0].ok === false, 'reader has no direct view SELECT')
  const noReadWrite = await db.query("SELECT has_table_privilege('ats_owner_only_login','owner_only_pilot_state','INSERT') AS i, has_table_privilege('ats_owner_only_login','owner_only_pilot_state','SELECT') AS s")
  want(noReadWrite.rows[0].i === false && noReadWrite.rows[0].s === false, 'reader has no base-table read/write privilege')

  await db.query("INSERT INTO owner_only_pilot_state (installation_id,installation_epoch,active_release_digest,state_sha256,state_file_sha256,state_bytes,authorization_expires_at,issued_at,operator_key_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [installationId, epoch, release, meta.canonicalPayloadSha256, meta.stateFileSha256, stateBytes, state.authorization.expiresAt, state.authorization.issuedAt, state.operatorSignature.keyId])
  await db.query("INSERT INTO owner_only_pilot_observation (installation_id,installation_epoch,active_release_digest,state_sha256,revoked,observed_at,fresh_until,revoked_at,reason) VALUES ($1,$2,$3,$4,false,now()-interval '30 seconds',now()+interval '4 minutes',NULL,NULL)", [installationId, epoch, release, meta.canonicalPayloadSha256])
  console.log('state + observation inserted')

  const q1 = await db.query("SELECT installation_id, state_sha256, observed_at FROM owner_only_pilot_runtime_read($1,$2,$3)", [installationId, epoch, release])
  want(q1.rows.length === 1 && q1.rows[0].state_sha256 === meta.canonicalPayloadSha256, 'reader function returns the current active state')

  // reader role can call the function but cannot read the view or base tables directly
  await db.exec('SET ROLE ats_owner_only_login')
  const qr = await db.query("SELECT installation_id FROM owner_only_pilot_runtime_read($1,$2,$3)", [installationId, epoch, release])
  want(qr.rows.length === 1, 'SET ROLE ats_owner_only_login can call reader function')
  let denied = false
  try { await db.query('SELECT * FROM owner_only_pilot_runtime_v1') } catch (e) { denied = true }
  want(denied, 'reader role cannot SELECT view directly')
  let deniedWrite = false
  try { await db.query("INSERT INTO owner_only_pilot_state (installation_id,installation_epoch,active_release_digest,state_sha256,state_file_sha256,state_bytes,authorization_expires_at,issued_at,operator_key_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", ['x',1,'a'*64,'b'*64,'c'*64,stateBytes,'2030-01-01T00:00:00Z','2029-01-01T00:00:00Z','d'*64]) } catch (e) { deniedWrite = true }
  want(deniedWrite, 'reader role cannot INSERT state')
  await db.exec('RESET ROLE')

  await db.query("UPDATE owner_only_pilot_observation SET revoked=true, revoked_at=now() WHERE installation_id=$1", [installationId])
  const q2 = await db.query("SELECT 1 AS n FROM owner_only_pilot_runtime_read($1,$2,$3)", [installationId, epoch, release])
  want(q2.rows.length === 0, 'revoked observation -> reader returns 0')
  await db.query("UPDATE owner_only_pilot_observation SET revoked=false, revoked_at=NULL, fresh_until=now()-interval '1 second' WHERE installation_id=$1", [installationId])
  const q3 = await db.query("SELECT 1 AS n FROM owner_only_pilot_runtime_read($1,$2,$3)", [installationId, epoch, release])
  want(q3.rows.length === 0, 'stale observation -> reader returns 0 (DB clock)')
  await db.query("UPDATE owner_only_pilot_observation SET fresh_until=now()+interval '4 minutes' WHERE installation_id=$1", [installationId])
  await db.query("UPDATE installations SET active=false WHERE id=$1", [installationId])
  const q4 = await db.query("SELECT 1 AS n FROM owner_only_pilot_runtime_read($1,$2,$3)", [installationId, epoch, release])
  want(q4.rows.length === 0, 'inactive installation -> reader returns 0')
  await db.query("UPDATE installations SET active=true WHERE id=$1", [installationId])

  await db.exec(readFileSync(rollbackPath, 'utf8'))
  console.log('rollback applied')
  const after = await db.query("SELECT to_regclass('public.owner_only_pilot_state') AS s, to_regclass('public.owner_only_pilot_observation') AS o, to_regclass('public.owner_only_pilot_runtime_v1') AS v, to_regprocedure('public.owner_only_pilot_runtime_read(text,bigint,text)') AS f")
  want(!after.rows[0].s && !after.rows[0].o && !after.rows[0].v && !after.rows[0].f, 'rollback removed view/function/tables')
  // after rollback the migration can be applied again (roles remain but DO block is idempotent)
  await db.exec(mig)
  console.log('PASS: migration re-applied after rollback')
  await db.exec(readFileSync(rollbackPath, 'utf8'))
  console.log(failures === 0 ? 'ALL PGLITE SQL CHECKS PASSED' : 'FAILURES=' + failures)
  process.exitCode = failures === 0 ? 0 : 1
} catch (e) {
  console.log('SQL CHECK ERROR:', e.message.slice(0, 1000))
  process.exitCode = 1
} finally {
  await db.close()
}
