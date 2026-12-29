import {requireResponder} from '@/lib/ad-to-text/responder-binding';
import {HANDOFF_REQUEST,consumeHandoff} from '@/lib/ad-to-text/responder-handoff';
import {setupApproval,workflowApproval,workflowOperator,workflowReviewHint,guard4PilotAuthority} from '@/lib/ad-to-text/workflow-approval';
import {reportRoutes} from '@/lib/ad-to-text/receiver';
import {artHash,leasedArt,variants} from '@/lib/ad-to-text/art';
import {bindSkill6PageTask,recordHandoff,reminders} from '@/lib/ad-to-text/handoff';
import {automations} from '@/lib/ad-to-text/events';
import {guide} from '@/lib/ad-to-text/guide';
import {sync} from '@/lib/ad-to-text/sync';
import {deployment} from '@/lib/ad-to-text/deployment';
import {start,delegate,renderPage} from '@/lib/ad-to-text/portal';
import { NextRequest } from 'next/server';
import {timingSafeEqual} from 'node:crypto';
import sharp from 'sharp';
import {tenantRegistration,requestHost,resolveTenantContext,TenantAccessError} from '@/lib/auth/tenant-context';
import {isAdToTextOwner,type OwnerAccessProfile} from '@/lib/ad-to-text/owner-access';
import {verifyCsrfToken,CSRF_COOKIE_NAME} from '@/lib/csrf-protection';
import {boundOrigin,setup,campaign,profile,requireThat,digest,run,uid,syncBoard,Issue} from '@/lib/ad-to-text/store';
import {type Body,jobAuthorized,lease,submit,list,progress,certify,command,draft,locked,STOP_SENTENCES} from '@/lib/ad-to-text/jobs';
import {results,requirePilotContact,incoming,outcome,readOutcomeMapping,register,field} from '@/lib/ad-to-text/events';
import {acceptSignedInbound,classifySignedInboundBody,signedInboundServerTimePayload} from '@/lib/ad-to-text/signed-inbound';
import {transfer,transferInfo} from '@/lib/ad-to-text/transfer';
import {launch} from '@/lib/ad-to-text/launch';
import {exportCampaign} from '@/lib/ad-to-text/export';

export const runtime='nodejs';
export const dynamic='force-dynamic';
type Context={params:Promise<{path:string[]}>};
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const json=(data:unknown,status=200)=>Response.json(data,{headers,status});
import {serviceRole,serviceCookieAllowed} from '@/lib/ad-to-text/service-actions';
import {authenticate,consume} from '@/lib/ad-to-text/service-auth';
const equals=(a:string,b:string)=>timingSafeEqual(Buffer.from(digest(a)),Buffer.from(digest(b)));
async function body(req:NextRequest,limit:number){
 const reader=req.body?.getReader();
 requireThat(reader,'Send a request body.');
 let length=0;
 const chunks:Uint8Array[]=[];
 while(true){
  const chunk=await reader.read();
  if(chunk.done)break;
  length+=chunk.value.length;
  if(length>limit){await reader.cancel();throw new Issue('This file is too large.',413);}
  chunks.push(chunk.value);
 }
 return Buffer.concat(chunks);
}
async function dispatch(req:NextRequest,ctx:Context,delegated=false):Promise<Response>{
 try{
  const path=(await ctx.params).path,action=path.join('/'),query=req.nextUrl.searchParams;
  const worker=serviceRole(action),write=req.method!=='GET';
  requireThat(process.env.AD_TO_TEXT_ENABLED==='1','This tool is turned off.',404);
  const host=requestHost(req);
  const t=worker||delegated?{...tenantRegistration(host),host,subject:'service',email:undefined}:await resolveTenantContext(req);
  const p=profile(t.companyId),base=boundOrigin(p,t);
  let signedBody='';
  if(worker){
   requireThat(req.method==='POST'&&!req.headers.has('authorization')&&serviceCookieAllowed(req.headers.get('cookie'))&&!req.headers.has('origin')&&
    process.env.DEMO_MODE!=='true'&&req.headers.get('content-type')==='application/json','Service access required.',403);
   signedBody=(await body(req,worker==='PORTAL'?15000000:2097152)).toString('utf8');
   authenticate(req.headers,p,worker,action,signedBody);
  }
  requireThat(t.installationId===p.installationId && base?.protocol==='https:' && base.hostname===t.host,'Check your connected workspace.',403);
  const cookie=req.cookies.get(CSRF_COOKIE_NAME)?.value;
  const csrf=digest([cookie,p.companyId,t.subject,'ad-to-text.v1'].join('|'));
  if(!worker&&!delegated){
   requireThat((!write&&action==='session'&&query.get('probe')==='1')||(req.method==='POST'&&action==='portal-start'),'Open the central workspace.',403);
   requireThat(isAdToTextOwner(t,p as OwnerAccessProfile,host),'Sign in with the owner account.',403);
   requireThat(!req.headers.has('sec-fetch-site')||req.headers.get('sec-fetch-site')==='same-origin','Open this from Command Center.',403);
   if(write){
    requireThat(req.headers.get('origin')===base.origin && await verifyCsrfToken(cookie) && (action==='portal-start'||equals(req.headers.get('x-ats-csrf')||'',csrf)),'Refresh your page and try again.',403);
    requireThat(req.method==='POST' && action==='portal-start','Unsupported request.',405);
   }
  }
  const db=setup();
  requireThat(db.prepare('SELECT 1 FROM workspaces WHERE id=? AND company_id=? AND archived_at IS NULL').get(p.workspaceId,p.companyId),'Workspace is unavailable.',403);
  if(worker==='PORTAL'){
   const envelope=JSON.parse(signedBody);
   const call=db.transaction(()=>{
    consume(db,p,'PORTAL',envelope);
    return delegate(db,base,envelope);
   }).immediate();
   if(!call)return json({ok:true});
   return dispatch(call.req,{params:Promise.resolve({path:call.path})},true);
  }
  if(action==='portal-start'&&!delegated)return json(await start(db,p,JSON.parse((await body(req,2048)).toString()),t));
  if(!write){
   if(path.length===2&&path[0]==='guides'&&p.guideBase==='/api/ad-to-text/guides')return await guide(path[1],req.headers.get('range'));
   if(action==='session'){
    if(query.get('probe')==='1')return json({enabled:true});
    requireThat(delegated||await verifyCsrfToken(cookie),'Refresh your page to start.',403);
    return json(db.transaction(()=>{
     const data=list(db,p,query.get('campaignId'),csrf);
     // A named stop already says what to click; the approval hint must not replace it with "Retry".
     if(data.run && !data.run.held && ['Building','Needs attention'].includes(data.run.status) && !Object.values(STOP_SENTENCES).includes(String(data.run.issue))){
       data.run.issue=workflowReviewHint(db,p,data.run.id)??data.run.issue;
     }
     return {...data,transfer:transferInfo(db,campaign(db,p,data.draft.id))};
    }).immediate());
   }
   if(path.length===2 && path[0]==='assets'){
    const asset=db.prepare("SELECT a.data,a.mime,a.campaign FROM ats_asset a JOIN ats_asset_purpose m ON m.asset=a.id AND m.purpose IN ('photo','art') WHERE a.id=?").get(path[1]) as {data:Buffer;mime:string;campaign:string}|undefined;
    requireThat(asset,'Image unavailable.',404);
    campaign(db,p,asset.campaign);
    return new Response(new Uint8Array(asset.data),{headers:{...headers,'Content-Type':asset.mime}});
   }
   if(path.length===3 && path[0]==='campaigns'){
    const c=campaign(db,p,path[1]);
    if(path[2]==='results')return json(results(db,c,query));
    if(path[2]==='export'){
     const file=await exportCampaign(db,p,c,run(db,c.runId));
     return new Response(new Uint8Array(file),{headers:{...headers,'Content-Type':'application/zip','Content-Disposition':'attachment; filename="ad-to-text-'+c.prefix+'.zip"'}});
    }
   }
   throw new Issue('Page unavailable.',404);
  }
  if(action==='assets'){
   const raw=await body(req,10*1024*1024+65536);
   const data=await new Response(new Uint8Array(raw),{headers:{'Content-Type':req.headers.get('content-type')||''}}).formData()
     .catch(()=>{throw new Issue('Use a single JPG, PNG or WebP image.',400);});
   const file=data.get('file'),id=field(data.get('campaignId'));
   campaign(db,p,id);
   requireThat(file && typeof file!=='string'&&file.size<=10*1024*1024,'Choose a photo under 10 MB.');
   const uploadBytes=Buffer.from(await file.arrayBuffer());
   requireThat(uploadBytes.length>0,'Use a single JPG, PNG or WebP image.');
   const photo=sharp(uploadBytes,{limitInputPixels:24000000,failOn:'error'});
   const info=await photo.metadata().catch(()=>null);
   requireThat(info && ['jpeg','png','webp'].includes(info.format||'') && (info.pages||1)===1,'Use a single JPG, PNG or WebP image.');
   const variant=data.has('variant')?field(data.get('variant')):'';
   const purpose=data.get('purpose');
   requireThat(variant?purpose==='art':purpose==='photo'||purpose==='mockup','Choose the image purpose.');
   if(variant){
    requireThat(variants.includes(variant),'Select one of your four ads.');
    const rotated=(info.orientation??1)>=5;
    requireThat((rotated?info.height:info.width)===1080&&(rotated?info.width:info.height)===('AB'.includes(variant)?1920:1080),'Upload artwork at the stated size.');
   }
   const bytes=await photo.rotate().resize({width:2160,height:2160,fit:'inside',withoutEnlargement:true}).webp({quality:90}).toBuffer().catch(()=>{throw new Issue('Use a single JPG, PNG or WebP image.',400);});
   requireThat(bytes.length<=10485760,'Choose a smaller image.');
   const assetId=uid();
   db.transaction(()=>{
    const c=campaign(db,p,id);
    requireThat(c.status==='Draft'&&!locked(db,c.id),'Reopen your draft first.',409);
    const size=db.prepare('SELECT TOTAL(length(data)) AS used FROM ats_asset WHERE campaign=?').get(c.id) as {used:number};
    requireThat(size.used+bytes.length<52428800,'This campaign has reached its upload limit.');
    db.prepare('INSERT INTO ats_asset VALUES(?,?,?,?)').run(assetId,c.id,'image/webp',bytes);
    db.prepare('INSERT INTO ats_asset_purpose VALUES(?,?)').run(assetId,purpose);
    if(variant)db.prepare('INSERT INTO ats_art VALUES(?,?,?,?)').run(assetId,c.id,variant,artHash(bytes));
   }).immediate();
   return json({assetId,url:'/api/ad-to-text/assets/'+assetId});
  }
  const raw=worker?signedBody:(await body(req,262144)).toString('utf8');
  const b=JSON.parse(raw) as Body;
  requireThat(b && typeof b==='object'&&!Array.isArray(b),'Please send your information again.');
  const responderRequest=action==='events/inbound'&&b.schema===HANDOFF_REQUEST;
  if(responderRequest)requireThat(worker==='EVENT'&&!delegated,'Use the signed EVENT service.',403);
  const inboundEnvelope=action==='events/inbound'&&!responderRequest?classifySignedInboundBody(b):'legacy';
  requireThat(inboundEnvelope!=='invalid','Invalid signed inbound envelope.',400);
  const signedInboundEnvelope=inboundEnvelope==='signed';
  if(signedInboundEnvelope)requireThat(worker==='EVENT'&&!delegated,'Use the signed EVENT service.',403);
  let guard4Pilot: Awaited<ReturnType<typeof guard4PilotAuthority>>;
  if(worker==='WRITER'&&action==='workflow-approval'){
   try{guard4Pilot=await guard4PilotAuthority(p,JSON.parse(String(b.intent)));}catch{guard4Pilot=undefined;}
  }
  if(worker==='HISTORY'&&action!=='history/sync'){
   requireThat(b.historical===true&&b.recordOnly===true&&(action!=='history/inbound'||b.replyPermitted===false),'History is read only.',403);
  }
  if(worker==='EVENT')requireThat(!b.historical,'Use the history service.',403);
  if(['events/inbound','events/outcomes','history/inbound','history/outcomes'].includes(action)&&!signedInboundEnvelope&&!responderRequest)requirePilotContact(p,b);
  const operator=worker==='WRITER' && (action==='workflow-approval'||action==='setup-approval') ? await workflowOperator(p) : null;
  const response=db.transaction(()=>{
   if(worker)consume(db,p,worker,b);
   switch(action){
    case 'render':case 'art':case 'page-task':case 'workflow-approval':case 'fence':{
     const r=run(db,field(b.runId));
     requireThat(r && r.fence && r.fence===b.fence && r.status==='Building' && r.untilMs>Date.now(),'Your work session has ended.',409);
     const c=campaign(db,p,r.campaign),job=JSON.parse(r.job);
     requireThat(jobAuthorized(p,c,r)&&c.status==='Building'&&c.revision===r.revision&&c.runId===r.id&&!locked(db,c.id)&&job.controller===digest(p.ownerSubject)&&
       (job.command!=='install'||(job.expires>Date.now()&&job.number&&p.lines.includes(job.number)&&job.answers.domain===p.domain)),
       'Review the current plan.',409);
     if(action==='fence'&&(job.command==='install'||job.command==='resume'))requireResponder(p,job);
     if(job.command==='install'&&job.adoptionOnly&&action!=='page-task')
       throw new Issue('Adoption permits readback only.',403);
     if(action==='workflow-approval'){
       requireThat(worker==='WRITER'&&operator,'Use the signed installer.',403);
       return workflowApproval(db,p,r,b,operator,guard4Pilot);
     }
     if(action==='render')return {approvedJob:job};
     if(action==='art')return leasedArt(db,job,field(b.variant));
     if(action==='page-task')return bindSkill6PageTask(db,p,r,b);
     return {ok:true};
    }
    case 'setup-approval':
     requireThat(operator,'Use the signed installer.',403);
     return setupApproval(db,p,b,operator);
    case 'receiver-status':return reportRoutes(db,p,b);
    case 'history/sync':return sync(db,p,b);
    case 'deployment':return deployment(db,p,b);
    case 'claim':
     requireThat(b.contract==='ad-to-text.v1'&&b.locationId===p.locationId,'Update your installer.',409);
     return lease(db,p,b);
    case 'progress':return progress(db,p,b);
    case 'certify':return certify(db,p,b);
    case 'history/inbound':return incoming(db,p,b);
    case 'events/inbound':{
     if(responderRequest)return consumeHandoff(db,p,b);
     if(!signedInboundEnvelope)return incoming(db,p,b);
     // Server time is authoritative for freshness: a caller-supplied nowMs is ignored
     // so queued delivery cannot freeze the signed-inbound freshness window.
     return acceptSignedInbound(db,p,signedInboundServerTimePayload(b.signedInbound as Record<string,unknown>));
    }
    case 'notices':return b.automations===true||b.unpublished!==undefined?automations(db,p,b):reminders(db,p,b);
    case 'history/outcomes':case 'events/outcomes':{
     if(b.schema==='ats.outcome-mapping.v1'){
      requireThat(action==='events/outcomes'&&worker==='EVENT'&&!delegated,'Use the signed EVENT service.',403);
      return readOutcomeMapping(db,p,b);
     }
     const receipt=outcome(db,p,b);
     if(receipt.accepted)recordHandoff(db,campaign(db,p,field(b.campaignId)),b);
     return receipt;
    }
    case 'visits':return register(db,p,b);
    case 'pair':case 'pending':case 'launch':case 'opened':case 'exchange':case 'ack':return launch(db,p,action,b,base.origin);
    case 'commands':return command(db,p,b);
    case 'draft':{
     const c=campaign(db,p,field(b.campaignId));
     requireThat(!locked(db,c.id),'Finish your transfer first.',409);
     return draft(db,c,b);
    }
    case 'submit':requireThat(process.env.AD_TO_TEXT_STOP_BUILDS!=='1','New builds are paused.',409);return submit(db,campaign(db,p,field(b.campaignId)),p,b);
    case 'transfer':case 'cancel-transfer':case 'import':case 'reconcile':case 'accept':
     return transfer(db,p,campaign(db,p,field(b.campaignId)),action,b);
    default:throw new Issue('Action unavailable.',404);
   }
  }).immediate();
  if(action==='render'){
   const rendered=await renderPage(p,(response as {approvedJob:Record<string,any>}).approvedJob,b.photoUrl);
   const current=run(db,field(b.runId));
   requireThat(current&&current.fence===b.fence&&current.status==='Building'&&current.untilMs>Date.now(),'Lease expired.',409);
   return json(rendered);
  }
  if(['claim','progress','commands','submit','certify','accept'].includes(action))syncBoard(db,p);
  return json(response);
 }catch(err){
  if(err instanceof Issue)return json({error:err.message},err.status);
  if(err instanceof TenantAccessError)return json({error:'Sign in to your own Command Center.'},403);
  if(err instanceof SyntaxError)return json({error:'Check the details and try again.'},400);
  return json({error:'Your request could not finish. Ask your assistant to check the saved work.'},500);
 }
}
export function GET(req:NextRequest,ctx:Context){return dispatch(req,ctx)}
export {GET as POST,GET as PATCH};
