import {NextResponse,type NextRequest} from 'next/server'
import {headers,check,refuse,cookie,db} from '@/lib/core'
import {session,connect,record,uploadPart,csrf} from '@/lib/connector'
import {guide} from '@/lib/media'
import {ownerOnlyGate} from '@/lib/owner-only-pilot'
import {ownerOnlyStoreEnabled,loadOwnerOnlyStateForSession} from '@/lib/owner-only-pilot-store'

export const runtime='nodejs'
export const dynamic='force-dynamic'
export const maxDuration=60
type Context={params:Promise<{path:string[]}>}
async function handle(req:NextRequest,context:Context){
 try{
  const parts=(await context.params).path,path=parts.join('/'),method=req.method
  check(parts.every(k=>/^[a-zA-Z0-9.-]+$/.test(k)),404)
  const s=await session(req,path)
  const stockMedia=!!s.media_hash&&s.media_hash===process.env.ATS_MEDIA_MANIFEST_SHA256
  if(method==='GET'&&parts[0]==='guides'){
   check(parts.length===2,404)
   if(ownerOnlyStoreEnabled()){
    // Owner-only pilot: the signed owner binding is authoritative for an owner-only
    // library; a stock media_hash must not bypass the owner gate.
    const ownerState=await loadOwnerOnlyStateForSession(s,Date.now())
    if(ownerState){
     check(ownerOnlyGate(s,{name:parts[1],range:req.headers.get('range')},{state:ownerState}).allow,404)
     return await guide(parts[1],req.headers.get('range'))
    }
    // An owner-launched session (signed provenance assertion) may never fall back to
    // the stock media path: no current state -> deny.
    if(s.owner_launch_assertion)check(false,404)
   }
   check(stockMedia,404)
   return await guide(parts[1],req.headers.get('range'))
  }
  if(method==='POST'&&parts[0]==='upload'&&parts.length===3){
   await uploadPart(req,s,parts[1],parts[2])
   return Response.json({ok:true},{headers})
  }
  if(method==='POST'&&path==='logout'){
   await db().query('DELETE FROM sessions WHERE token_hash=$1',[s.token_hash])
   // Local revocation is immediate even if the agent is offline.
   await connect(req,s,path).catch(()=>null)
   const out=NextResponse.json({ok:true,commandOrigin:s.scope.origin},{headers})
   out.cookies.set(cookie,'',{secure:true,httpOnly:true,sameSite:'lax',path:'/',maxAge:0})
   return out
  }
  check((method==='GET'&&/^(session|assets\/[a-f0-9-]{36}|campaigns\/[a-f0-9-]{36}\/(results|export))$/.test(path))||
    (method==='POST'&&/^(exchange|pending|ack|pair|commands|submit|transfer|cancel-transfer|import|accept|assets)$/.test(path))||
    (method==='PATCH'&&path==='draft'),404)
  const {res,op}=await connect(req,s,path)
  const type=res.headers.get('content-type')||''
  if(res.ok&&method==='GET'&&(path.startsWith('assets/')||path.endsWith('/export'))){
   const zip=path.endsWith('/export')
   check(type===(zip?'application/zip':'image/webp'),502)
   const h=new Headers({...headers,'Content-Type':type,'Cross-Origin-Resource-Policy':'same-origin'})
   if(zip)h.set('Content-Disposition','attachment; filename="ad-to-text-'+parts[1]+'.zip"')
   return new Response(res.body,{headers:h})
  }
  check(type.startsWith('application/json'),502)
  const value=await res.json()
  if(res.ok&&path==='session'){
   check(value.companyId===s.scope.companyId&&value.locationId===s.scope.locationId&&value.workspaceId===s.scope.workspaceId&&
     value.companyName===s.business&&value.userId===s.owner_hash)
   let guideBase=''
   if(ownerOnlyStoreEnabled()){
    // Query the owner-only store only for this eligible session request. If an owner-only
    // state exists, its gate is authoritative (stock media_hash cannot bypass it).
    const ownerState=await loadOwnerOnlyStateForSession(s,Date.now())
    if(ownerState)guideBase=ownerOnlyGate(s,null,{state:ownerState}).guideBase
    else if(!s.owner_launch_assertion&&stockMedia)guideBase='/api/ad-to-text/guides'
   }else if(stockMedia)guideBase='/api/ad-to-text/guides'
   Object.assign(value,{csrf:csrf(s),installationId:s.id,commandOrigin:s.scope.origin,boardUrl:s.scope.origin+'/tasks/all',
    guideBase})
  }
  await record(s,op,res.status,value)
  return Response.json(value,{headers,status:res.status})
 }catch(e){return refuse(e)}
}
export {handle as GET,handle as POST,handle as PATCH}