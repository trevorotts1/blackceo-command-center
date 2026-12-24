import {createHmac,randomBytes} from 'node:crypto'
import {type DB,type Profile,digest,requireThat,safeHttps} from './store'
import {secretFor,scope} from './service-auth'
import {NextRequest} from 'next/server'
const random=()=>randomBytes(32).toString('hex')
const release=()=>digest(process.env.AD_TO_TEXT_RELEASE||'')
const central=()=>process.env.AD_TO_TEXT_CENTRAL_ORIGIN!
const denied='Reopen Ad to Text from your Command Center.'
async function send(p:Profile,action:'authorize'|'render',data:object){
 const aud=central()
 requireThat(safeHttps(aud)&&new URL(aud).origin===aud&&aud!==p.commandOrigin,denied,503)
 if(p.pilotOnly===true)requireThat(!!process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN&&aud===process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN,denied,503)
 const body=JSON.stringify({...data,at:Date.now(),nonce:random(),aud,scope:scope(p),owner:digest(p.ownerSubject),release:release()})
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
export async function start(db:DB,p:Profile,b:Record<string,unknown>){
 const grant=random()
 grants(db)
 db.prepare('INSERT INTO ats_portal_grant VALUES(?,?,?)').run(digest(grant),release(),Date.now()+31*60000)
 try{
  const {code}=await send(p,'authorize',{grant,campaignId:b.campaignId||'',ticket:b.ticket||''})
  requireThat(typeof code==='string'&&/^[a-f0-9]{64}$/.test(code),denied,503)
  return {endpoint:central()+'/api/enter',code}
 }catch(e){
  db.prepare('DELETE FROM ats_portal_grant WHERE id=?').run(digest(grant))
  throw e
 }
}
export function delegate(db:DB,base:URL,b:Record<string,unknown>){
 grants(db)
 const {grant,method,path,query,contentType,payload}=b
 requireThat(typeof grant==='string'&&db.prepare('SELECT 1 FROM ats_portal_grant WHERE id=? AND release=? AND expires>?')
  .get(digest(grant),release(),Date.now()),denied,403)
 requireThat(typeof path==='string'&&typeof query==='string'&&query.length<=4096&&typeof contentType==='string'&&typeof payload==='string'&&(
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
 const fields=['style','offer','founder','facts','draft','domain','path','quote','attribution','customLayout','customAlign',
  'customHierarchy','customSpacing','customCtaShape','customCtaPosition','customBackground','customButton','customHeadline','customSupporting']
 const {visitScope,prefix,number,publicBase,revision}=job
 const answers=Object.fromEntries(fields.map(k=>[k,job.answers[k]??'']))
 answers.facts=answers.facts.split(/\r?\n/).map((v:string)=>v.trim()).filter(Boolean).slice(0,answers.style==='10'?3:answers.style==='4'?2:1).join('\n')
 const {fragment}=await send(p,'render',{runId:job.runId,photoUrl,job:{visitScope,prefix,number,publicBase,revision,companyName:p.companyName,answers}})
 requireThat(typeof fragment==='string'&&fragment.length>0,denied,503)
 return {fragment}
}
