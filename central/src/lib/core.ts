import {createHash,createCipheriv,createDecipheriv,randomBytes,createHmac,timingSafeEqual} from 'node:crypto'
import {Pool} from 'pg'
import {isDeepStrictEqual} from 'node:util'
export const cookie='__Host-ats'
export const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex')
export const random=()=>randomBytes(32).toString('hex')
export const mac=(key:string,s:string)=>createHmac('sha256',key).update(s).digest('hex')
export const hex=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
export class Denied extends Error{constructor(public status:number){super('Access unavailable')}}
export function check(ok:unknown,status=403):asserts ok{if(!ok)throw new Denied(status)}
export function origin(){
 const url=process.env.ATS_ORIGIN
 check(url&&url.startsWith('https://')&&new URL(url).origin===url,503)
 return url
}
export const headers={'Cache-Control':'private, no-store','Referrer-Policy':'same-origin'}
export function refuse(e:unknown){
 const status=e instanceof Denied?e.status:503
 return Response.json({error:status===409?'Refresh your campaign before continuing.':
   status===413?'This upload is too large.':status>=500?'Connection interrupted. Reopen your saved work before retrying.':
   'Open Ad to Text again from your Command Center.'},{headers,status})
}
let pool:Pool|undefined
export function db(){
 if(!pool){
  const connectionString=process.env.DATABASE_URL
  check(connectionString,503)
  const url=new URL(connectionString)
  check(['postgres:','postgresql:'].includes(url.protocol)&&url.hostname&&
   !Array.from(url.searchParams.keys()).some(k=>/^ssl/i.test(k)),503)
  pool=new Pool({connectionString,ssl:{rejectUnauthorized:true,ca:process.env.ATS_DATABASE_CA?.replace(/\\n/g,'\n')},
   max:3,idleTimeoutMillis:15000,connectionTimeoutMillis:5000,statement_timeout:10000,allowExitOnIdle:true})
  pool.on('error',()=>console.error('Database connection interrupted'))
 }
 return pool
}
function vault(){
 const key=process.env.ATS_VAULT_KEY
 check(hex(key),503)
 return Buffer.from(key,'hex')
}
export function seal(label:string,data:Buffer|string){
 const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',vault(),iv)
 c.setAAD(Buffer.from(label))
 return Buffer.concat([iv,c.update(Buffer.from(data)),c.final(),c.getAuthTag()]).toString('base64')
}
export function open(label:string,value:string){
 const b=Buffer.from(value,'base64'),d=createDecipheriv('aes-256-gcm',vault(),b.subarray(0,12))
 d.setAAD(Buffer.from(label))
 d.setAuthTag(b.subarray(-16))
 return Buffer.concat([d.update(b.subarray(12,-16)),d.final()])
}
export type Account={id:string;scope:Record<string,string>;business:string;owner_hash:string;epoch:string;release_hash:string;media_hash:string;key_box:string}
type PortalAccess={scope:Account['scope'];role:'PORTAL';tokenId:string;clientId:string;clientSecret:string}
export function validatePortal(record:PortalAccess,scope:Account['scope'],secret:string){
 check(record && Object.keys(record).sort().join(',')==='clientId,clientSecret,role,scope,tokenId' &&
  record.role==='PORTAL' && isDeepStrictEqual(record.scope,scope) &&
  typeof record.tokenId==='string' && /^[a-f0-9-]{36}$/.test(record.tokenId) &&
  typeof record.clientId==='string' && /^[a-zA-Z0-9_-]{8,128}\.access$/.test(record.clientId) &&
  typeof record.clientSecret==='string' && /^(?:[a-fA-F0-9]{64}|cfast_[a-zA-Z0-9]{48})$/.test(record.clientSecret) &&
  record.clientSecret!==secret && record.clientSecret!==process.env.ATS_VAULT_KEY,503)
 return record
}
function portal(a:Account):{secret:string;edge?:PortalAccess}{
 const raw=open('portal/'+a.id,a.key_box).toString()
 // Existing self-hosted installations may use only the signed service request.
 if(hex(raw))return {secret:raw}
 const {secret,edge}=JSON.parse(raw)
 check(hex(secret),503)
 return {secret,edge:validatePortal(edge,a.scope,secret)}
}
export const key=(a:Account)=>portal(a).secret
export function portalHeaders(a:Account):Record<string,string>{
 const {edge}=portal(a)
 if(!edge)return {}
 return {'CF-Access-Client-Id':edge.clientId,'CF-Access-Client-Secret':edge.clientSecret}
}
export async function read(req:Request,limit:number){
 const reader=req.body?.getReader(),parts:Uint8Array[]=[]
 check(reader,400)
 let n=0
 while(true){
  const {done,value}=await reader.read()
  if(done)break
  n+=value.length
  if(n>limit){await reader.cancel();throw new Denied(413)}
  parts.push(value)
 }
 return Buffer.concat(parts)
}
export async function signed(req:Request,kind:'authorize'|'render'){
 check(new URL(req.url).origin===origin()&&!req.headers.has('origin')&&!req.headers.has('cookie'))
 const raw=(await read(req,kind==='authorize'?8192:524288)).toString()
 const b=JSON.parse(raw)
 check(typeof b?.scope?.installationId==='string'&&b.aud===origin()&&hex(b.nonce)&&Number.isSafeInteger(b.at)&&Math.abs(Date.now()-b.at)<60000)
 const a=(await db().query<Account>('SELECT * FROM installations WHERE id=$1 AND active',[b.scope.installationId])).rows[0]
 const sig=req.headers.get('x-ats-signature')
 check(a&&hex(sig)&&timingSafeEqual(Buffer.from(sig),Buffer.from(mac(key(a),'ats.'+kind+'.v1\n'+raw))))
 check(isDeepStrictEqual(a.scope,b.scope)&&a.owner_hash===b.owner&&a.release_hash===b.release)
 check((await db().query("INSERT INTO requests VALUES($1,$2,now()+interval '3 minutes') ON CONFLICT DO NOTHING",[a.id,b.nonce])).rowCount,409)
 return {a,b}
}
export async function cleanup(){
 await db().query('DELETE FROM requests WHERE expires<=now(); DELETE FROM launches WHERE expires<=now(); DELETE FROM sessions WHERE expires<=now(); DELETE FROM upload_parts WHERE expires<=now()')
}
