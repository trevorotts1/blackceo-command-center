// Run on the trusted release workstation only. Do not upload a server packet.
//
// Modes:
//   check PACKET       read-only readiness, target verification and exact state reconciliation
//   status PACKET      alias for check
//   readiness          read-only database target/schema/role verification (no packet)
//   add PACKET         register exactly once, with lost-commit readback
//   rotate PACKET OLD  re-register a reviewed change
//   suspend PACKET     disable central access for the exact current packet
//
// All output is a single sanitized JSON status line: outcome, state, field
// labels, booleans and the non-secret release digest. No secrets, row contents,
// owner hashes, scope values or business names are printed. Writes are never
// retried automatically.
import {readFileSync,realpathSync,lstatSync} from 'node:fs'
import {createPublicKey,verify} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {dirname} from 'node:path'
import {check,db,hash,hex,origin,seal,open,validatePortal} from '../src/lib/core'
import {inspectReadiness,loadRelatedRows,reconcileExisting,type ExistingState,type ExpectedRegistration,type ReadinessReport,type RegistrationRow} from './registration'

type RegistrationValues=[string,Record<string,string>,string,string,string,string,string,string]
type Plan='add'|'rotate'|'suspend'
type Command=Plan|'check'|'readiness'
type Parsed={command:Command;packet?:string;previous?:string;expectHost?:string;expectDatabase?:string}
type Prepared={values:RegistrationValues;expected:ExpectedRegistration;portalPlain:string;digest:string;pilot:boolean;channel:string}
type Preflight={readiness:ReadinessReport;existing:ExistingState|null}

function portalSecret(mode:Plan,scope:Record<string,string>,secret:string,pilot:boolean){
 const pinned=process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN
 const path=process.env.ATS_PORTAL_ACCESS_FILE
 // Require the independent pin for a pilot and whenever registration would
 // otherwise omit portal access. Nonpilot suspension remains unchanged.
 if(pilot||(mode!=='suspend'&&!path))check(pinned)
 if(pinned){
  const pin=new URL(pinned)
  check(pin.protocol==='https:'&&pin.origin===pinned&&!pin.username&&!pin.password&&!pin.port)
 }
 check(!pilot||origin()===pinned)
 if(mode==='suspend')return secret
 if(!path){
  check(!pilot&&origin()!==pinned)
  return secret
 }
 const info=lstatSync(path),parent=lstatSync(dirname(path))
 check(path===realpathSync(path)&&info.isFile()&&info.nlink===1&&info.size<=8192&&parent.isDirectory()&&
  [parent,info].every(x=>x.uid===process.getuid?.()&&!(x.mode&0o077)))
 const edge=validatePortal(JSON.parse(readFileSync(path,'utf8')),scope,secret)
 check(edge.tokenId===process.env.ATS_VERIFIED_PORTAL_TOKEN_ID)
 return JSON.stringify({secret,edge})
}

function prepareRelease(path:string,mode:Plan):Prepared{
 const stat=lstatSync(path)
 check(path===realpathSync(path)&&stat.isFile()&&stat.uid===process.getuid?.()&&!(stat.mode&0o077))
 const packet=JSON.parse(readFileSync(path,'utf8'))
 const trusted=createPublicKey((process.env.AD_TO_TEXT_RELEASE_PUBLIC_KEY||'').replace(/\\n/g,'\n'))
 const raw=packet.AD_TO_TEXT_RELEASE
 check(trusted.asymmetricKeyType==='ed25519'&&verify(null,Buffer.from(raw),trusted,Buffer.from(packet.AD_TO_TEXT_RELEASE_SIGNATURE,'base64')))
 const g=JSON.parse(raw)
 check(g.schema==='ats.release.v1'&&g.centralOrigin===origin()&&g.centralOrigin===packet.AD_TO_TEXT_CENTRAL_ORIGIN&&
  hash(packet.AD_TO_TEXT_LOCATIONS)===g.profileHash&&hash(packet.AD_TO_TEXT_SERVICE_KEYS)===g.serviceHash)
 const profiles=JSON.parse(packet.AD_TO_TEXT_LOCATIONS),services=JSON.parse(packet.AD_TO_TEXT_SERVICE_KEYS)
 check(profiles.length===1&&services.length===1)
 const p=profiles[0],{scope,keys}=services[0]
 check(p.pilotOnly===undefined||typeof p.pilotOnly==='boolean')
 check(p.enabled===true&&p.ownerSubject&&p.ownerSubject!=='operator:api'&&p.companyName&&hex(keys.PORTAL))
 check(typeof g.guideHash==='string'&&g.channel===(p.pilotOnly?'pilot':'production')&&(g.guideHash?hex(g.guideHash)&&g.guideHash===process.env.ATS_MEDIA_MANIFEST_SHA256:p.pilotOnly))
 const {installationId:id,companyId,locationId,tenantId,workspaceId,permissionRevision,commandOrigin:cc}=p
 check(mode==='suspend'||(typeof permissionRevision==='string'&&!permissionRevision.startsWith('setup-')))
 check(isDeepStrictEqual(scope,{installationId:id,companyId,tenantId,locationId,workspaceId,permissionRevision,origin:cc}))
 check(Object.values(scope).every(x=>typeof x==='string'&&x.trim()&&x.length<=256))
 const url=new URL(cc)
 check(url.origin===cc&&url.protocol==='https:'&&!url.port&&cc!==origin()&&/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname))
 const portalPlain=portalSecret(mode,scope,keys.PORTAL,p.pilotOnly===true)
 const values:RegistrationValues=[id,scope,p.companyName,hash(p.ownerSubject),hash(raw),g.guideHash,seal('portal/'+id,portalPlain),hash(keys.PORTAL)]
 return {values,expected:{id,scope,business:p.companyName,owner_hash:values[3],release_hash:values[4],media_hash:values[5],key_hash:values[7]},portalPlain,digest:values[4],pilot:p.pilotOnly===true,channel:g.channel}
}

function parseArgs(argv:string[]):Parsed{
 const aliases:Record<string,string>={status:'check'}
 const raw=argv[0]||''
 const command=(aliases[raw]||raw) as Command
 if(!['add','rotate','suspend','check','readiness'].includes(command))throw new Error('usage')
 const positional:string[]=[]
 let expectHost=process.env.ATS_REGISTRATION_EXPECT_HOST?.trim()||undefined
 let expectDatabase=process.env.ATS_REGISTRATION_EXPECT_DATABASE?.trim()||undefined
 const rest=argv.slice(1)
 for(let i=0;i<rest.length;i++){
  const arg=rest[i]
  if(arg==='--expect-host'||arg==='--expect-database'){
   const value=rest[++i]?.trim()
   if(!value||value.includes('/')||value.includes(':'))throw new Error('usage')
   if(arg==='--expect-host')expectHost=value
   else expectDatabase=value
  }else if(arg.startsWith('--'))throw new Error('usage')
  else positional.push(arg)
 }
 if(command==='readiness'){
  if(positional.length)throw new Error('usage')
  return {command,expectHost,expectDatabase}
 }
 if(command==='rotate'){
  if(positional.length!==2)throw new Error('usage')
  return {command,packet:positional[0],previous:positional[1],expectHost,expectDatabase}
 }
 if(positional.length!==1)throw new Error('usage')
 return {command,packet:positional[0],expectHost,expectDatabase}
}

function emit(report:Record<string,unknown>){console.log(JSON.stringify(report))}

// pg / pg-connection-string honours ?host= and ?port= overrides, so a URL's
// text hostname is not necessarily the host it connects to. Reject any
// non-empty query before connecting; the operator wrapper strips its URL.
function databaseUrlHasQuery(){
 const raw=process.env.DATABASE_URL
 if(!raw)return false
 try{return Boolean(new URL(raw).search)}catch{return false}
}

function errorTag(e:unknown){
 const x=e as {code?:unknown;status?:unknown}|null|undefined
 if(typeof x?.status==='number')return 'validation-'+x.status
 if(typeof x?.code==='string'&&/^[A-Za-z0-9_]{2,40}$/.test(x.code))return 'error-'+x.code
 if(e instanceof SyntaxError)return 'invalid-json'
 return 'error'
}

function blocked(command:string,e:unknown,extra:Record<string,unknown>={}){
 emit({command,outcome:'blocked',failures:[errorTag(e)],...extra})
 return 1
}

function readinessFields(r:ReadinessReport){
 return {target:r.target,schema:r.schema,roles:r.roles,failures:r.failures,warnings:r.warnings}
}

function keyBoxVerifier(prepared:Prepared){
 return (row:RegistrationRow)=>{
  try{return open('portal/'+row.id,row.key_box).toString()===prepared.portalPlain}catch{return false}
 }
}

async function readPreflight(prepared:Prepared,parsed:Parsed):Promise<Preflight>{
 const client=await db().connect()
 try{
  await client.query('BEGIN TRANSACTION READ ONLY')
  try{
   const readiness=await inspectReadiness(client,{databaseUrl:process.env.DATABASE_URL as string,expectedHost:parsed.expectHost,expectedDatabase:parsed.expectDatabase})
   let existing:ExistingState|null=null
   const usable=!readiness.schema.missingTables.includes('installations')&&
    !readiness.schema.columnProblems.some(x=>x.startsWith('installations.'))
   if(usable)existing=reconcileExisting(await loadRelatedRows(client,prepared.expected),prepared.expected,keyBoxVerifier(prepared))
   return {readiness,existing}
  }finally{await client.query('ROLLBACK').catch(()=>{})}
 }finally{client.release()}
}

async function readRowsNow(prepared:Prepared):Promise<RegistrationRow[]>{
 const client=await db().connect()
 try{
  await client.query('BEGIN TRANSACTION READ ONLY')
  try{return await loadRelatedRows(client,prepared.expected)}
  finally{await client.query('ROLLBACK').catch(()=>{})}
 }finally{client.release()}
}

function waitBriefly(){return new Promise<void>(resolve=>setTimeout(resolve,250))}

async function readReadiness(parsed:Parsed):Promise<ReadinessReport>{
 const client=await db().connect()
 try{
  await client.query('BEGIN TRANSACTION READ ONLY')
  try{return await inspectReadiness(client,{databaseUrl:process.env.DATABASE_URL as string,expectedHost:parsed.expectHost,expectedDatabase:parsed.expectDatabase})}
  finally{await client.query('ROLLBACK').catch(()=>{})}
 }finally{client.release()}
}

async function commandReadiness(parsed:Parsed):Promise<number>{
 let readiness:ReadinessReport|null=null
 try{readiness=await readReadiness(parsed)}catch(e){return blocked('readiness',e)}
 if(!readiness)return blocked('readiness',new Error('no result'))
 emit({command:'readiness',outcome:readiness.ready?'ready':'blocked',readOnly:true,...readinessFields(readiness),guidance:readiness.ready?'Target, schema and role separation verified read-only.':'Read-only readiness check did not pass; resolve failures[].'})
 return readiness.ready?0:1
}

async function commandCheck(parsed:Parsed):Promise<number>{
 let prepared:Prepared
 try{prepared=prepareRelease(parsed.packet as string,'add')}catch(e){return blocked('check',e)}
 let preflight:Preflight
 try{preflight=await readPreflight(prepared,parsed)}catch(e){return blocked('check',e,{releaseDigest:prepared.digest})}
 const {readiness,existing}=preflight
 const outcome=!readiness.ready?'blocked':existing===null?'blocked':existing.state==='conflict'?'conflict':existing.state==='matching'?'already-registered':'ready'
 const report:Record<string,unknown>={command:'check',outcome,existing:existing?.state??'unknown',releaseDigest:prepared.digest,readOnly:true,...readinessFields(readiness)}
 if(existing?.state==='conflict')report.differences=existing.differences
 if(outcome==='blocked'&&readiness.ready&&existing===null)report.failures=[...readiness.failures,'reconciliation_unavailable']
 report.guidance=outcome==='ready'?'Read-only preflight passed. Run add once with the same inputs.':outcome==='already-registered'?'Exact registration already present; do not run add.':outcome==='conflict'?'Existing registration conflicts; do not run add. Review differences[].':'Read-only preflight did not pass; no write was attempted.'
 emit(report)
 return outcome==='ready'||outcome==='already-registered'?0:1
}

async function reconcileUncertainAdd(prepared:Prepared):Promise<number>{
 await waitBriefly()
 let state:ExistingState|null=null
 try{state=reconcileExisting(await readRowsNow(prepared),prepared.expected,keyBoxVerifier(prepared))}catch{}
 if(state?.state==='matching'){
  emit({command:'add',outcome:'saved-verified',existing:'matching',commit:'unconfirmed',releaseDigest:prepared.digest,guidance:'A fresh read-only read confirms the exact registration. Do not run add again.'})
  return 0
 }
 if(state?.state==='absent'){
  emit({command:'add',outcome:'not-committed',existing:'absent',commit:'unconfirmed',releaseDigest:prepared.digest,guidance:'A fresh read-only read shows no registration. Do not retry automatically; run check and only if it says ready and absent, run add once.'})
  return 2
 }
 if(state?.state==='conflict'){
  emit({command:'add',outcome:'conflict',existing:'conflict',differences:state.differences,commit:'unconfirmed',releaseDigest:prepared.digest,guidance:'A fresh read-only read shows a conflicting registration. Do not retry; review differences[].'})
  return 2
 }
 emit({command:'add',outcome:'unverified',existing:'unknown',commit:'unconfirmed',releaseDigest:prepared.digest,guidance:'The commit response was lost and readback could not complete. Do not retry add; run the read-only check first.'})
 return 2
}

async function commandAdd(parsed:Parsed):Promise<number>{
 let prepared:Prepared
 try{prepared=prepareRelease(parsed.packet as string,'add')}catch(e){return blocked('add',e)}
 const digest=prepared.digest
 let preflight:Preflight
 try{preflight=await readPreflight(prepared,parsed)}catch(e){return blocked('add',e,{releaseDigest:digest})}
 const {readiness,existing}=preflight
 if(!readiness.ready){
  emit({command:'add',outcome:'blocked',existing:existing?.state??'unknown',releaseDigest:digest,...readinessFields(readiness),guidance:'No registration change was made. Resolve failures[]; then rerun check.'})
  return 1
 }
 if(existing===null){
  emit({command:'add',outcome:'blocked',existing:'unknown',failures:['reconciliation_unavailable'],releaseDigest:digest,guidance:'No registration change was made. Rerun check.'})
  return 1
 }
 if(existing.state==='conflict'){
  emit({command:'add',outcome:'conflict',existing:'conflict',differences:existing.differences,releaseDigest:digest,guidance:'No change was made. Resolve differences[] with a reviewed revision; do not overwrite.'})
  return 1
 }
 if(existing.state==='matching'){
  emit({command:'add',outcome:'already-registered',existing:'matching',releaseDigest:digest,guidance:'Exact registration already active; no change was made. Do not run add again.'})
  return 0
 }
 let client
 try{client=await db().connect()}catch(e){return blocked('add',e,{releaseDigest:digest})}
 let committed=false,commitAttempted=false,failure:unknown=null
 try{
  await client.query('BEGIN')
  const current=reconcileExisting(await loadRelatedRows(client,prepared.expected),prepared.expected,keyBoxVerifier(prepared))
  if(current.state==='matching'){
   await client.query('ROLLBACK')
   emit({command:'add',outcome:'already-registered',existing:'matching',releaseDigest:digest,guidance:'Exact registration already active; no change was made. Do not run add again.'})
   return 0
  }
  if(current.state==='conflict'){
   await client.query('ROLLBACK')
   emit({command:'add',outcome:'conflict',existing:'conflict',differences:current.differences,releaseDigest:digest,guidance:'No change was made. Resolve differences[] with a reviewed revision; do not overwrite.'})
   return 1
  }
  const inserted=await client.query('INSERT INTO installations (id,scope,business,owner_hash,release_hash,media_hash,key_box,key_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id',prepared.values)
  if((inserted.rowCount??0)===0){
   const after=reconcileExisting(await loadRelatedRows(client,prepared.expected),prepared.expected,keyBoxVerifier(prepared))
   await client.query('ROLLBACK')
   if(after.state==='matching'){
    emit({command:'add',outcome:'already-registered',existing:'matching',releaseDigest:digest,guidance:'Exact registration is already active; no change was made. Do not run add again.'})
    return 0
   }
   if(after.state==='conflict'){
    emit({command:'add',outcome:'conflict',existing:'conflict',differences:after.differences,releaseDigest:digest,guidance:'No change was made. Resolve differences[] with a reviewed revision; do not overwrite.'})
    return 1
   }
   emit({command:'add',outcome:'blocked',existing:'unknown',failures:['insert_conflict_unresolved'],releaseDigest:digest,guidance:'The insert conflicted but no state could be classified. No change is claimed; run check.'})
   return 1
  }
  commitAttempted=true
  await client.query('COMMIT')
  committed=true
 }catch(e){
  failure=e
  if(!commitAttempted){try{await client.query('ROLLBACK')}catch{}}
 }finally{
  if(failure&&!committed)client.release(failure instanceof Error?failure:true)
  else client.release()
 }
 if(committed){
  emit({command:'add',outcome:'saved',existing:'absent',releaseDigest:digest,guidance:'Registration saved. Record releaseDigest; do not run add again.'})
  return 0
 }
 if(commitAttempted)return await reconcileUncertainAdd(prepared)
 let state:ExistingState|null=null
 try{state=reconcileExisting(await readRowsNow(prepared),prepared.expected,keyBoxVerifier(prepared))}catch{}
 emit({command:'add',outcome:'blocked',existing:state?.state??'unknown',...(state?.state==='conflict'?{differences:state.differences}:{}),failures:[errorTag(failure)],releaseDigest:digest,guidance:'The write did not confirm. No saved registration is claimed. Run check before deciding whether to add once.'})
 return 1
}

function sameStableScope(old:any,scope:Record<string,string>){
 return Boolean(old&&old.scope)&&['origin','locationId','tenantId','companyId','workspaceId'].every(k=>old.scope[k]===scope[k])
}

function epochAfter(epoch:unknown):string|null{const n=Number(epoch);return Number.isSafeInteger(n)&&n>=0?String(n+1):null}

async function commandAdvance(parsed:Parsed):Promise<number>{
 const command=parsed.command as 'rotate'|'suspend'
 let prepared:Prepared
 try{prepared=prepareRelease(parsed.packet as string,command)}catch(e){return blocked(command,e)}
 const digest=prepared.digest
 if(command==='rotate'&&!hex(parsed.previous)){emit({command,outcome:'blocked',failures:['invalid_previous_digest'],releaseDigest:digest});return 1}
 // Advance is a write path too: it must pass the same read-only target,
 // schema and role readiness check, including the two target pins, before
 // any BEGIN / FOR UPDATE / UPDATE. Never trust leftover prior verification.
 let readiness:ReadinessReport
 try{readiness=await readReadiness(parsed)}catch(e){return blocked(command,e,{releaseDigest:digest})}
 if(!readiness.ready){
  emit({command,outcome:'blocked',releaseDigest:digest,...readinessFields(readiness),guidance:'No change was made. Read-only readiness/target verification failed before BEGIN; resolve failures[].'})
  return 1
 }
 let client
 try{client=await db().connect()}catch(e){return blocked(command,e,{releaseDigest:digest})}
 let committed=false,commitAttempted=false,failure:unknown=null,old:any=null
 try{
  await client.query('BEGIN')
  old=(await client.query('SELECT * FROM installations WHERE id=$1 FOR UPDATE',[prepared.values[0]])).rows[0]
  if(!old){
   await client.query('ROLLBACK')
   emit({command,outcome:'conflict',existing:'absent',failures:['row_absent'],releaseDigest:digest,guidance:'No change was made. The signed installation is not registered.'})
   return 1
  }
  if(!sameStableScope(old,prepared.values[1])){
   await client.query('ROLLBACK')
   emit({command,outcome:'conflict',existing:'conflict',failures:['scope_mismatch'],releaseDigest:digest,guidance:'No change was made. A changed tenant, location, origin, workspace or company requires a reviewed migration.'})
   return 1
  }
  if(command==='suspend'){
   if(old.release_hash!==prepared.values[4]){
    await client.query('ROLLBACK')
    emit({command,outcome:'conflict',existing:'conflict',failures:['release_hash_mismatch'],releaseDigest:digest,guidance:'No change was made. Supply the exact currently registered signed packet.'})
    return 1
   }
   await client.query('UPDATE installations SET active=false,epoch=epoch+1 WHERE id=$1',[old.id])
  }else{
   if(old.release_hash!==parsed.previous){
    await client.query('ROLLBACK')
    emit({command,outcome:'conflict',existing:'conflict',failures:['previous_release_mismatch'],releaseDigest:digest,guidance:'No change was made. Supply the exact current release digest as OLD.'})
    return 1
   }
   if(old.key_hash===prepared.values[7]){
    await client.query('ROLLBACK')
    emit({command,outcome:'conflict',existing:'conflict',failures:['key_hash_unchanged'],releaseDigest:digest,guidance:'No change was made. Rotation requires fresh portal material.'})
    return 1
   }
   if(old.release_hash===prepared.values[4]){
    await client.query('ROLLBACK')
    emit({command,outcome:'conflict',existing:'conflict',failures:['release_hash_unchanged'],releaseDigest:digest,guidance:'No change was made. Rotation requires a new signed release.'})
    return 1
   }
   await client.query('UPDATE installations SET scope=$2,business=$3,owner_hash=$4,release_hash=$5,media_hash=$6,key_box=$7,key_hash=$8,epoch=epoch+1,active=true WHERE id=$1',prepared.values)
  }
  await client.query('DELETE FROM launches WHERE installation=$1',[old.id])
  await client.query('DELETE FROM sessions WHERE installation=$1',[old.id])
  commitAttempted=true
  await client.query('COMMIT')
  committed=true
 }catch(e){
  failure=e
  if(!commitAttempted){try{await client.query('ROLLBACK')}catch{}}
 }finally{
  if(failure&&!committed)client.release(failure instanceof Error?failure:true)
  else client.release()
 }
 if(committed){
  emit({command,outcome:command==='suspend'?'suspended':'saved',releaseDigest:digest,guidance:command==='suspend'?'Central access suspended for the exact current packet.':'Registration updated. Record releaseDigest; do not repeat.'})
  return 0
 }
 if(commitAttempted){
  await waitBriefly()
  let rows:RegistrationRow[]|null=null
  try{rows=await readRowsNow(prepared)}catch{}
  if(command==='rotate'&&rows){
   const state=reconcileExisting(rows,prepared.expected,keyBoxVerifier(prepared))
   if(state.state==='matching'){
    emit({command,outcome:'saved-verified',existing:'matching',commit:'unconfirmed',releaseDigest:digest,guidance:'A fresh read-only read confirms the new signed registration. Do not run rotate again.'})
    return 0
   }
   emit({command,outcome:'unverified',existing:state.state,commit:'unconfirmed',...(state.state==='conflict'?{differences:state.differences}:{}),releaseDigest:digest,guidance:'The commit response was lost and readback does not match the new signed release. Do not repeat rotate automatically; run check with the new packet first.'})
   return 2
  }
  if(command==='suspend'&&rows){
   const row=rows.find(r=>r.id===prepared.expected.id)
   const next=epochAfter(old?.epoch)
   if(row&&row.active===false&&next!==null&&String(row.epoch)===next){
    emit({command:'suspend',outcome:'suspended-verified',commit:'unconfirmed',releaseDigest:digest,guidance:'A fresh read-only read confirms the suspended state and advanced epoch. Do not run suspend again.'})
    return 0
   }
   emit({command:'suspend',outcome:'unverified',existing:'unknown',commit:'unconfirmed',releaseDigest:digest,guidance:'The commit response was lost and readback does not prove the suspended state. Do not repeat suspend automatically; run check.'})
   return 2
  }
  emit({command,outcome:'unverified',existing:'unknown',commit:'unconfirmed',releaseDigest:digest,guidance:'The commit response was lost and readback could not run. Do not retry automatically; run check.'})
  return 2
 }
 emit({command,outcome:'blocked',failures:[errorTag(failure)],releaseDigest:digest,guidance:'No confirmed change was made. Run check before trying again.'})
 return 1
}

async function run():Promise<number>{
 let parsed:Parsed
 try{parsed=parseArgs(process.argv.slice(2))}catch{
  emit({command:'unknown',outcome:'blocked',failures:['usage'],guidance:'usage: register.ts readiness | check PACKET | add PACKET | rotate NEW_PACKET OLD_RELEASE_DIGEST | suspend PACKET; both --expect-host HOST and --expect-database NAME (or ATS_REGISTRATION_EXPECT_HOST / ATS_REGISTRATION_EXPECT_DATABASE) are required for every command'})
  return 1
 }
 if(!parsed.expectHost||!parsed.expectDatabase){
  emit({command:parsed.command,outcome:'blocked',failures:['target.unpinned'],readOnly:parsed.command==='check'||parsed.command==='readiness',guidance:'Target pin required: supply both --expect-host and --expect-database (or both ATS_REGISTRATION_EXPECT_HOST and ATS_REGISTRATION_EXPECT_DATABASE). No read or write was performed.'})
  return 1
 }
 if(databaseUrlHasQuery()){
  emit({command:parsed.command,outcome:'blocked',failures:['database_url_query'],readOnly:parsed.command==='check'||parsed.command==='readiness',guidance:'DATABASE_URL must have no query string (including host/port or SSL overrides); use a query-stripped direct owner URL. No read or write was performed.'})
  return 1
 }
 try{
  if(parsed.command==='readiness')return await commandReadiness(parsed)
  if(parsed.command==='check')return await commandCheck(parsed)
  if(parsed.command==='add')return await commandAdd(parsed)
  return await commandAdvance(parsed)
 }catch(e){return blocked(parsed.command,e)}
}

run().then(code=>{process.exitCode=code}).catch(()=>{
 emit({command:'unknown',outcome:'blocked',failures:['unexpected']})
 process.exitCode=1
}).finally(async()=>{try{if(process.env.DATABASE_URL)await db().end()}catch{}})
