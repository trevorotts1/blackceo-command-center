import {createHash,createHmac,randomBytes} from 'node:crypto'
import {type DB,type Profile,campaign,digest,requireThat,safeHttps} from './store'
import {secretFor,scope} from './service-auth'
import {launchForPortal,launchTicket} from './launch'
import {NextRequest} from 'next/server'
const random=()=>randomBytes(32).toString('hex')
const release=()=>digest(process.env.AD_TO_TEXT_RELEASE||'')

export const OWNER_LAUNCH_ASSERTION_SCHEMA='ats.owner-launch-assertion.v1'
export const OWNER_LAUNCH_ASSERTION_VERSION=1
export const OWNER_LAUNCH_ASSERTION_TTL_MS=8*60*60000
export type OwnerLaunchActor={subject:string;email?:string|null;sessionKind?:string|null}
export function ownerLaunchAssertionFor(p:Profile,actor:OwnerLaunchActor,grant:string,now=Date.now()){
 const sessionKind=actor.sessionKind==='owner'?'owner':'access-only'
 const actorSubject=sessionKind==='owner'?actor.subject:(actor.email??actor.subject)
 const ownerActorSha256=createHash('sha256').update('ats.owner-actor.v1\n'+actorSubject).digest('hex')
 return {schema:OWNER_LAUNCH_ASSERTION_SCHEMA,version:OWNER_LAUNCH_ASSERTION_VERSION,ownerActorSha256,sessionKind,
  ownerSubject:digest(p.ownerSubject),grantSha256:digest(grant),installationId:p.installationId,
  activeReleaseDigest:release(),issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+OWNER_LAUNCH_ASSERTION_TTL_MS).toISOString()}
}
const central=()=>process.env.AD_TO_TEXT_CENTRAL_ORIGIN!
const denied='Reopen Ad to Text from your Command Center.'
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const maxPayload=15_000_000
async function send(p:Profile,action:'authorize'|'render',data:object,at=Date.now()){
 const aud=central()
 requireThat(safeHttps(aud)&&new URL(aud).origin===aud&&aud!==p.commandOrigin,denied,503)
 if(p.pilotOnly===true)requireThat(!!process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN&&aud===process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN,denied,503)
 const body=JSON.stringify({...data,at,nonce:random(),aud,scope:scope(p),owner:digest(p.ownerSubject),release:release()})
 const signature=createHmac('sha256',secretFor(p,'PORTAL')).update('ats.'+action+'.v1\n'+body).digest('hex')
 const headers:Record<string,string>={'content-type':'application/json','x-ats-signature':signature}
 const previewKey=process.env.AD_TO_TEXT_VERCEL_PREVIEW_KEY
 if(previewKey){
  requireThat(p.pilotOnly===true&&aud===process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN,denied,503)
  headers['x-vercel-protection-bypass']=previewKey
 }
 const response=await fetch(aud+'/api/'+action,{method:'POST',body,headers,
   cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)})
 requireThat(response.ok,denied,503)
 return await response.json()
}
function grants(db:DB){
 db.exec('CREATE TABLE IF NOT EXISTS ats_portal_grant (id TEXT PRIMARY KEY, release TEXT NOT NULL, expires INTEGER NOT NULL)')
 db.prepare('DELETE FROM ats_portal_grant WHERE expires<=?').run(Date.now())
}
export async function start(db:DB,p:Profile,b:Record<string,unknown>,actor?:OwnerLaunchActor){
 // The launcher supplies a campaign hint and/or a signed launch fragment. Validate
 // both here, before a grant is issued, and never trust an unverified campaign id.
 const campaignId=b.campaignId??''
 const ticket=b.ticket??''
 requireThat(campaignId===''||(typeof campaignId==='string'&&uuid.test(campaignId)),denied,400)
 requireThat(ticket===''||(typeof ticket==='string'&&ticket.length<=256&&!/[\x00-\x1f]/.test(ticket)),denied,400)
 let selected=campaignId as string
 if(ticket){
  const claim=launchTicket(db,p,ticket as string)
  // One-time: a redeemed ticket cannot be used again to mint a grant/session.
  requireThat(!claim.used,'This link was already used.',410)
  requireThat(!selected||selected===claim.campaignId,denied,400)
  selected=claim.campaignId
 }
 if(selected)campaign(db,p,selected)
 const owner=actor?.sessionKind==='owner'
 // Signed owner dashboard opens without a ticket: pick the unambiguous sole
 // available scoped campaign. Zero or multiple leave the selection empty.
 if(owner&&!ticket&&!selected){
  const sole=db.prepare(
   "SELECT MAX(id) AS id FROM ats_campaign WHERE company=? AND location=? AND workspace=? AND status!='Archived' HAVING COUNT(*)=1"
  ).get(p.companyId,p.locationId,p.workspaceId) as {id:string}|undefined
  if(sole?.id)selected=sole.id
 }
 const grant=random()
 grants(db)
 db.prepare('INSERT INTO ats_portal_grant VALUES(?,?,?)').run(digest(grant),release(),Date.now()+OWNER_LAUNCH_ASSERTION_TTL_MS+60000)
 let minted=''
 try{
  if(actor&&actor.sessionKind&&actor.sessionKind!=='owner')requireThat(false,denied,403)
  const at=Date.now()
  // An authenticated owner with no incoming ticket gets a fresh real one-time
  // launch ticket for the selected existing campaign, delivered only inside the
  // sealed authorize envelope (never in the response, logs or helpers).
  if(owner&&!ticket&&selected)minted=launchForPortal(db,p,selected).ticket
  const data:Record<string,unknown>={grant,campaignId:selected,ticket:minted||ticket}
  if(actor)data.ownerLaunchAssertion=ownerLaunchAssertionFor(p,actor,grant,at)
  const {code}=await send(p,'authorize',data,at)
  requireThat(typeof code==='string'&&/^[a-f0-9]{64}$/.test(code),denied,503)
  return {endpoint:central()+'/api/enter',code}
 }catch(e){
  db.prepare('DELETE FROM ats_portal_grant WHERE id=?').run(digest(grant))
  // A failed handoff must not leave a pending command on the paired device.
  if(minted)db.prepare('DELETE FROM ats_launch WHERE company=? AND hash=? AND used IS NULL').run(p.companyId,digest(minted))
  throw e
 }
}
export function delegate(db:DB,base:URL,b:Record<string,unknown>){
 grants(db)
 const {grant,method,path,query,contentType,payload}=b
 requireThat(typeof grant==='string'&&db.prepare('SELECT 1 FROM ats_portal_grant WHERE id=? AND release=? AND expires>?')
  .get(digest(grant),release(),Date.now()),denied,403)
 requireThat(typeof path==='string'&&typeof query==='string'&&query.length<=4096&&typeof contentType==='string'&&contentType.length<=256&&
  typeof payload==='string'&&payload.length<=20_000_000&&Buffer.byteLength(payload,'base64')<=maxPayload&&(
   (method==='GET'&&/^(session|assets\/[a-f0-9-]{36}|campaigns\/[a-f0-9-]{36}\/(results|export))$/.test(path))||
   (method==='POST'&&/^(logout|exchange|ack|pending|pair|commands|submit|assets|transfer|cancel-transfer|import|accept)$/.test(path))||
   (method==='PATCH'&&path==='draft')),denied,403)
 if(path==='logout'){
  db.prepare('DELETE FROM ats_portal_grant WHERE id=?').run(digest(grant))
  return null
 }
 const url=new URL('/api/ad-to-text/'+path,base)
 url.search=query
 url.searchParams.delete('probe')
 const req=new NextRequest(url,{method,headers:{host:base.host,'content-type':contentType},
   body:method==='GET'?undefined:new Uint8Array(Buffer.from(payload,'base64'))})
 return {req,grant,path:path.split('/')}
}
export async function renderPage(p:Profile,job:Record<string,any>,photoUrl:unknown){
 requireThat(job.command==='install'&&!job.adoptionOnly&&typeof photoUrl==='string'&&(!photoUrl||safeHttps(photoUrl)),denied,409)
 const fields=['style','offer','founder','facts','draft','domain','path','quote','attribution','quoteRights','customLayout','customAlign',
  'customHierarchy','customSpacing','customCtaShape','customCtaPosition','customBackground','customButton','customHeadline','customSupporting']
 const {visitScope,prefix,number,publicBase,revision}=job
 const answers=Object.fromEntries(fields.map(k=>[k,job.answers[k]??'']))
 answers.facts=answers.facts.split(/\r?\n/).map((v:string)=>v.trim()).filter(Boolean).slice(0,answers.style==='10'?3:answers.style==='4'?2:1).join('\n')
 const {fragment}=await send(p,'render',{runId:job.runId,photoUrl,job:{visitScope,prefix,number,publicBase,revision,companyName:p.companyName,answers}})
 requireThat(typeof fragment==='string'&&fragment.length>0,denied,503)
 return {fragment}
}
