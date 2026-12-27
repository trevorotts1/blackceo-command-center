import {randomBytes,randomUUID} from 'node:crypto'
import type {NextRequest} from 'next/server'
import {db,hex,hash,open,seal,key,portalHeaders,mac,origin,cookie,check,read,type Account} from './core'
import type {OwnerLaunchAssertion} from './owner-launch-assertion'

type Session=Account&{token_hash:string;tab_hash:string;sealed:string;owner_launch_assertion?:OwnerLaunchAssertion}
const chunk=2*1024*1024
export const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
export const csrf=(s:Session)=>mac(key(s),'ats.csrf.v1\n'+s.token_hash)
function sealedSession(s:Session):{grant:string;owner_launch_assertion?:OwnerLaunchAssertion}{
 const raw=open('grant/'+s.id+'/'+s.token_hash,s.sealed).toString()
 if(raw.startsWith('{')){
  try{
   const v=JSON.parse(raw)
   if(v&&typeof v.grant==='string'&&(v.ownerLaunchAssertion===undefined||typeof v.ownerLaunchAssertion==='object'))
    return {grant:v.grant,...(v.ownerLaunchAssertion===undefined?{}:{owner_launch_assertion:v.ownerLaunchAssertion})}
  }catch{}
 }
 return {grant:raw}
}
export async function session(req:NextRequest,path:string){
 const token=req.cookies.get(cookie)?.value
 check(new URL(req.url).origin===origin()&&hex(token),401)
 const s=(await db().query<Session>('SELECT i.*,s.token_hash,s.tab_hash,s.sealed FROM sessions s JOIN installations i ON i.id=s.installation AND i.epoch=s.epoch WHERE s.token_hash=$1 AND s.expires>now() AND i.active',[hash(token)])).rows[0]
 check(s,401)
 const site=req.headers.get('sec-fetch-site')
 check(!site||site==='same-origin'||(site==='none'&&req.method==='GET'))
 const native=req.method==='GET'&&/^(guides\/[a-z]+\.(jpg|mp4|vtt)|assets\/[a-f0-9-]{36}|campaigns\/[a-f0-9-]{36}\/export)$/.test(path)
 // Invalid guide names are unavailable even to a signed-in player. Keep the
 // workspace check and never treat these requests as native media reads.
 if(!native)check(hash(req.headers.get('x-ats-workspace')||'')===s.tab_hash,
  req.method==='GET'&&path.startsWith('guides/')?404:403)
 if(req.method!=='GET'){
  check(req.headers.get('origin')===origin())
  if(path!=='exchange')check(req.headers.get('x-ats-csrf')===csrf(s))
 }
 // New sessions seal {grant, ownerLaunchAssertion}; legacy sessions seal grant only.
 // Decode assertion for the owner-only gate; never reject legacy sessions here.
 try{const q=sealedSession(s);if(q.owner_launch_assertion!==undefined)(s as any).owner_launch_assertion=q.owner_launch_assertion}catch{}
 return s
}
export async function uploadPart(req:NextRequest,s:Session,id:string,part:string){
 check(uuid.test(id)&&/^[0-4]$/.test(part)&&req.headers.get('content-type')==='application/octet-stream',400)
 const data=await read(req,chunk)
 check(data.length,400)
 const client=await db().connect()
 try{
  await client.query('BEGIN')
  check((await client.query('SELECT 1 FROM sessions WHERE token_hash=$1 AND expires>now() FOR UPDATE',[s.token_hash])).rowCount,401)
  const n=await client.query('SELECT count(*)::int AS n FROM upload_parts WHERE session=$1 AND expires>now()',[s.token_hash])
  check(n.rows[0].n<25,429)
  await client.query("INSERT INTO upload_parts VALUES ($1,$2,$3,$4,now()+interval '10 minutes') ON CONFLICT(session,upload,part) DO UPDATE SET sealed=excluded.sealed,expires=excluded.expires",
    [s.token_hash,id,part,seal([s.token_hash,id,part].join('/'),data)])
  await client.query('COMMIT')
 }catch(e){await client.query('ROLLBACK');throw e}
 finally{client.release()}
}
async function assemble(s:Session,data:Buffer){
 let control:any=null
 try{control=JSON.parse(data.toString())}catch{}
 check(control&&typeof control==='object'&&!Array.isArray(control),400)
 const {uploadId,campaignId,count,mime,variant,purpose}=control
 check(uuid.test(uploadId)&&uuid.test(campaignId)&&Number.isInteger(count)&&count>=2&&count<=5&&
  ['image/jpeg','image/png','image/webp'].includes(mime)&&['photo','mockup','art'].includes(purpose)&&
  (purpose==='art'?typeof variant==='string'&&/^[ABCD]$/.test(variant):variant==null||variant===''),400)
 const {rows}=await db().query('SELECT part,sealed FROM upload_parts WHERE session=$1 AND upload=$2 AND expires>now() ORDER BY part',[s.token_hash,uploadId])
 check(rows.length===count,409)
 const file=rows.map((row,i)=>{
  check(row.part===i,409)
  const part=open([s.token_hash,uploadId,i].join('/'),row.sealed)
  check(i===count-1||part.length===chunk,409)
  return new Uint8Array(part)
 })
 const form=new FormData()
 form.set('file',new Blob(file,{type:mime}),'upload')
 form.set('campaignId',campaignId)
 form.set('purpose',purpose)
 if(variant)form.set('variant',variant)
 const multipart=new Response(form)
 return {data:Buffer.from(await multipart.arrayBuffer()),type:multipart.headers.get('content-type')!,uploadId}
}
export async function connect(req:NextRequest,s:Session,path:string){
 const method=req.method,query=req.nextUrl.search
 check(query.length<=4096,400)
 let type=req.headers.get('content-type')||'',uploadId=''
 let data:Buffer=method==='GET'?Buffer.alloc(0):await read(req,path==='assets'?3400000:262144)
 if(path==='assets'&&type.startsWith('application/json')){
  const assembled=await assemble(s,data)
  data=assembled.data;type=assembled.type;uploadId=assembled.uploadId
 }
 if(method!=='GET')check(path==='assets'?type.startsWith('multipart/form-data;'):type.startsWith('application/json'),400)
 const op=method!=='GET'&&!['pending','exchange','ack','logout'].includes(path)?randomUUID():null
 if(op)await db().query('INSERT INTO operations(installation,op,action,request_hash) VALUES($1,$2,$3,$4)',[s.id,op,path,hash(data)])
 const {grant}=sealedSession(s)
 const raw=JSON.stringify({grant,method,path,query,contentType:type,payload:data.toString('base64'),
  serviceScope:s.scope,requestNonce:randomBytes(16).toString('hex')})
 const stamp=String(Math.floor(Date.now()/1000))
 const signature=mac(key(s),['ats.v2','portal',stamp,raw].join('\n'))
 const res=await fetch(s.scope.origin+'/api/ad-to-text/portal',{method:'POST',body:raw,
  headers:{...portalHeaders(s),'x-ats-time':stamp,'x-ats-signature':signature,'content-type':'application/json'},
  cache:'no-store',redirect:'error',signal:AbortSignal.timeout(45000)})
 if(res.ok&&uploadId)await db().query('DELETE FROM upload_parts WHERE session=$1 AND upload=$2',[s.token_hash,uploadId])
 return {res,op}
}
export async function record(s:Session,op:string|null,status:number,value:Record<string,any>){
 if(status===200&&value.draft){
  const draft=value.draft
  check(uuid.test(draft.id)&&Number.isSafeInteger(draft.revision))
  const raw=JSON.stringify(draft),digest=hash(raw)
  const label=['draft',s.id,draft.id,draft.revision,digest].join('/')
  await db().query('INSERT INTO campaign_history(installation,campaign,revision,content_hash,snapshot) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    [s.id,draft.id,draft.revision,digest,seal(label,raw)])
 }
 if(op)await db().query('UPDATE operations SET status=$3,receipt=$4 WHERE installation=$1 AND op=$2',
  [s.id,op,status,seal('op/'+s.id+'/'+op,JSON.stringify(value))])
}
