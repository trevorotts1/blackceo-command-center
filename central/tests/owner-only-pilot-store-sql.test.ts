// @ts-nocheck
// SQL-backed fixture for the owner-only pilot store: real migration + roles +
// DB-clock read/rollback against disposable PGlite (PostgreSQL WASM). No live DB.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'

test('PGlite SQL fixture: migration, roles, DB clock, immutability, rollback', async (t) => {
  let pgliteMod
  try { pgliteMod = await import('@electric-sql/pglite') } catch {}
  const PGlite = pgliteMod?.PGlite
  if (!PGlite) { t.skip('PGlite unavailable'); return }
const C=fileURLToPath(new URL('..', import.meta.url)); const MIG=readFileSync(C+'/migration-owner-only-pilot-store.sql','utf8'); const ROLL=readFileSync(C+'/rollback-owner-only-pilot-store.sql','utf8');
const sha=b=>createHash('sha256').update(b).digest('hex'); let passed=0; const ok=m=>{passed++;console.log('PASS '+m)};
const INST='inst-sql-fixture-1', EPOCH=7, REL='a'.repeat(64);
const INSTALL=`CREATE TABLE installations (id text PRIMARY KEY, scope jsonb NOT NULL, business text NOT NULL, owner_hash text NOT NULL, release_hash text NOT NULL, media_hash text NOT NULL, key_box text NOT NULL, key_hash text UNIQUE NOT NULL, epoch bigint NOT NULL DEFAULT 1, active boolean NOT NULL DEFAULT true, CHECK(id=scope->>'installationId' AND scope ?& ARRAY['installationId','tenantId','companyId','locationId','workspaceId','origin','permissionRevision'])); CREATE UNIQUE INDEX one_cc ON installations ((scope->>'origin')); CREATE UNIQUE INDEX one_tenant ON installations ((scope->>'tenantId')); CREATE UNIQUE INDEX one_location ON installations ((scope->>'locationId'));`;
const db=new PGlite();
const read=()=>db.query('SELECT * FROM owner_only_pilot_runtime_read($1::text,$2::bigint,$3::text)',[INST,EPOCH,REL]);
async function addInstall(){await db.query("INSERT INTO installations (id,scope,business,owner_hash,release_hash,media_hash,key_box,key_hash,epoch,active) VALUES ($1,$2::jsonb,'Synthetic',repeat('c',64),$3,repeat('d',64),'key-box',repeat('e',64),$4,true)",[INST,JSON.stringify({installationId:INST,tenantId:'tenant-'+INST,companyId:'company-'+INST,locationId:'location-'+INST,workspaceId:'workspace-'+INST,origin:'https://sql-fixture.example.invalid',permissionRevision:'perm-1'}),REL,EPOCH])}
const bytes=(label='A')=>Buffer.from('{"schema":"ats.owner-only-pilot-media-runtime-state.v1","sqlFixture":"'+label+'"}\n')
let stateA, stateB;
async function addState(bytes, expires='120 seconds'){ const s=sha(bytes); const f=sha(Buffer.concat([bytes,Buffer.from('fixture')])); await db.query("INSERT INTO owner_only_pilot_state (installation_id,installation_epoch,active_release_digest,state_sha256,state_file_sha256,state_bytes,authorization_expires_at,issued_at,operator_key_id) VALUES ($1,$2,$3,$4,$5,$6,now()+$7::interval,now()-interval '60 seconds',repeat('f',64))",[INST,EPOCH,REL,s,f,bytes,expires]); return s }
async function pointObs(stateSha,{revoked=false,observed='-5 seconds',fresh='250 seconds'}={}){await db.query("INSERT INTO owner_only_pilot_observation (installation_id,installation_epoch,active_release_digest,state_sha256,revoked,observed_at,fresh_until,revoked_at,reason) VALUES ($1,$2,$3,$4,$5,now()+$6::interval,now()+$7::interval,CASE WHEN $5 THEN now() ELSE NULL END,CASE WHEN $5 THEN 'fixture revoke' ELSE NULL END) ON CONFLICT(installation_id) DO UPDATE SET state_sha256=EXCLUDED.state_sha256,revoked=EXCLUDED.revoked,observed_at=EXCLUDED.observed_at,fresh_until=EXCLUDED.fresh_until,revoked_at=EXCLUDED.revoked_at,reason=EXCLUDED.reason",[INST,EPOCH,REL,stateSha,revoked,observed,fresh])}
const denied=async q=>{let d=false;try{await db.query(q)}catch(e){d=true}assert.ok(d,'expected denial: '+q)}
await (async()=>{try{
 await db.exec(INSTALL); await addInstall(); await db.exec(MIG); ok('install + migration apply');
 stateA=await addState(bytes('A')); await pointObs(stateA);
 await db.exec('SET ROLE ats_owner_only_login'); assert.equal((await read()).rows.length,1); ok('reader login EXECUTE function returns 1');
 await denied('SELECT count(*) FROM owner_only_pilot_state'); await denied('SELECT count(*) FROM owner_only_pilot_runtime_v1'); await denied('SELECT count(*) FROM installations'); ok('reader denied base/view/installations');
 await denied("INSERT INTO owner_only_pilot_state (installation_id) VALUES ('x')"); ok('reader denied INSERT state');
 await db.exec('RESET ROLE');
 await db.query("UPDATE owner_only_pilot_observation SET observed_at=now()-interval '10 seconds', fresh_until=now()-interval '1 second' WHERE installation_id=$1",[INST]); assert.equal((await read()).rows.length,0); ok('DB now() rejects stale observation');
 await pointObs(stateA); assert.equal((await read()).rows.length,1); await db.query("UPDATE owner_only_pilot_observation SET revoked=true,revoked_at=now(),reason='fixture' WHERE installation_id=$1",[INST]); assert.equal((await read()).rows.length,0); ok('revoked observation rejected');
 await pointObs(stateA); await db.query('UPDATE installations SET active=false WHERE id=$1',[INST]); assert.equal((await read()).rows.length,0); await db.query('UPDATE installations SET active=true WHERE id=$1',[INST]); ok('inactive installation rejected');
 assert.equal((await db.query('SELECT * FROM owner_only_pilot_runtime_read($1::text,$2::bigint,$3::text)',[INST,EPOCH+1,REL])).rows.length,0); assert.equal((await db.query('SELECT * FROM owner_only_pilot_runtime_read($1::text,$2::bigint,$3::text)',[INST,EPOCH,'b'.repeat(64)])).rows.length,0); ok('wrong epoch/release rejected');
 await db.query("UPDATE owner_only_pilot_observation SET observed_at=now()+interval '301 seconds', fresh_until=now()+interval '601 seconds' WHERE installation_id=$1",[INST]); assert.equal((await read()).rows.length,0); await pointObs(stateA); ok('future observation rejected');
 stateB=await addState(bytes('B')); await pointObs(stateB); let rr=(await read()).rows; assert.equal(rr.length,1); assert.equal(rr[0].state_sha256,stateB); ok('replacement pointer returns new state B');
 await db.query("INSERT INTO owner_only_pilot_state (installation_id,installation_epoch,active_release_digest,state_sha256,state_file_sha256,state_bytes,authorization_expires_at,issued_at,operator_key_id) VALUES ($1,$2,$3,$4,$5,$6,now()+interval '10 seconds',now()-interval '10 seconds',repeat('f',64))",[INST,EPOCH,REL,stateA,'2'.repeat(64),bytes('A')]).then(()=>{throw new Error('duplicate allowed')}).catch(e=>{assert.ok(/duplicate key|unique/i.test(e.message),e.message)}); ok('duplicate state digest rejected');
 for (const q of ["UPDATE owner_only_pilot_state SET state_sha256='x'","DELETE FROM owner_only_pilot_state","TRUNCATE owner_only_pilot_state"]) await denied(q); ok('state update/delete/truncate denied by immutability triggers');
 await db.query("INSERT INTO owner_only_pilot_state (installation_id,installation_epoch,active_release_digest,state_sha256,state_file_sha256,state_bytes,authorization_expires_at,issued_at,operator_key_id) VALUES ($1,$2,$3,$4,$5,$6,now()-interval '1 second',now()-interval '60 seconds',repeat('f',64))",[INST,EPOCH,REL,'1'.repeat(64),'2'.repeat(64),bytes('EXP')]).catch(e=>{throw e}); await pointObs('1'.repeat(64)); assert.equal((await read()).rows.length,0); await pointObs(stateB); ok('expired authorization rejected');
 await db.exec('SET ROLE ats_owner_only_operator_login'); let lr=await db.query('SELECT id, epoch, release_hash, active FROM owner_only_pilot_lock_installation($1)',[INST]); assert.equal(lr.rows.length,1); assert.equal(lr.rows[0].id,INST); ok('operator login calls lock helper');
 await denied('SELECT * FROM installations'); await denied('UPDATE installations SET active=false'); ok('operator has no direct installations read/update');
 let ur=await db.query("UPDATE owner_only_pilot_observation SET reason='sql-fixture' WHERE installation_id=$1",[INST]); assert.equal(ur.affectedRows,1); ok('operator can update observation');
 await db.exec('RESET ROLE');
 await db.exec(ROLL); assert.equal((await db.query("SELECT to_regclass('public.owner_only_pilot_state') AS x")).rows[0].x,null); ok('rollback drops store objects');
 await db.exec(MIG); assert.equal((await db.query("SELECT to_regclass('public.owner_only_pilot_state') AS x")).rows[0].x!=null,true); ok('migration reapplies after rollback');
 await db.exec(readFileSync(C+'/migration-owner-only-pilot-observation-decision.sql','utf8')); ok('observation-decision ledger migration applies after base');
 let lp=await db.query("SELECT has_table_privilege('ats_owner_only_operator','owner_only_pilot_observation_decision','SELECT') AS osel, has_table_privilege('ats_owner_only_operator','owner_only_pilot_observation_decision','INSERT') AS oins, has_table_privilege('ats_owner_only_operator','owner_only_pilot_observation_decision','DELETE') AS odel, has_table_privilege('ats_owner_only_login','owner_only_pilot_observation_decision','SELECT') AS rsel");
 assert.equal(lp.rows[0].osel,true); assert.equal(lp.rows[0].oins,true); assert.equal(lp.rows[0].odel,false); assert.equal(lp.rows[0].rsel,false); ok('ledger grants SELECT+INSERT only to operator; reader has none');
 await db.exec(readFileSync(C+'/rollback-owner-only-pilot-observation-decision.sql','utf8')); assert.equal((await db.query("SELECT to_regclass('public.owner_only_pilot_observation_decision') AS x")).rows[0].x,null); ok('ledger rollback drops ledger table');
 await db.exec(readFileSync(C+'/migration-owner-only-pilot-observation-decision.sql','utf8')); assert.notEqual((await db.query("SELECT to_regclass('public.owner_only_pilot_observation_decision') AS x")).rows[0].x,null); ok('ledger migration re-applies after rollback');
 console.log('SQL_FIXTURE_PASSED '+passed);
 } catch(e){console.error('SQL_FIXTURE_FAIL',e.stack||e.message); process.exitCode=1;} finally { await db.close(); } })();
})