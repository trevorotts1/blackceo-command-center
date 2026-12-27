import { isDeepStrictEqual } from 'node:util';
import {requireResponder} from './responder-binding';
import { type Campaign,type Profile,type DB,campaign,run,digest,uid,requireThat,requireNativeResponder,safeHttps } from './store';
import { type Body,locked,jobAuthorized,requireOwnedResources } from './jobs';
import { field } from './events';

type Transfer={id:string;campaign:string;revision:number;state:string;digest:string;expires:number;receipt:string};
const returnKeys=new Set(['schema','mode','transferId','importId','companyId','workspaceId','locationId','campaignId',
 'runId','revision','planDigest','resourceBindings','operations','outcomes','evidenceRefs','publication','firstReply','unresolved']);
const reviewedKeys=['funnelFolderId','mediaFolderId','workflowFolderId','funnelId','stepId','pageId','agentId','workflowId','url'];
// Older returns can include transport labels. Only reviewedKeys may become adopted bindings.
const bindingKeys=new Set([...reviewedKeys,'funnelFolder','mediaFolder','workflowFolder','funnelName','stepName',
 'workflowName','agentName','knowledgeVersion','pageTaskId','workflowApi','workflowDriver']);
function safeReturn(value:unknown,depth=0):boolean{
 if(depth>16)return false;
 if(typeof value==='string'){
  // Retain metadata: and authorizationRef labels without allowing header or token syntax.
  return !/[<>]|javascript:|(?<!meta)data:|__proto__|authorization(?!Ref\b)|bearer\s|(?:api[_-]?key|token|password|secret|cookie)\s*[:=]|https?:\/\/[^/\s]*@/i.test(value);
 }
 if(!value||typeof value!=='object')return true;
 return Object.entries(value).every(([key,v])=>
  !/(?:(?:api|access|private|session|refresh|bearer)key|secret|password|passwd|credential|cookie|token|privateasset|mockup|base64|raw(?:body|message|conversation|transcript)|presenter)/i.test(key.replace(/[^a-z]/gi,'')) &&
  safeReturn(key,depth+1) && safeReturn(v,depth+1));
}
export function transferInfo(db:DB,c:Campaign){
 const t=db.prepare("SELECT * FROM ats_transfer WHERE campaign=? AND state!='closed'").get(c.id) as Transfer|undefined;
 if(!t)return;
 const data=JSON.parse(t.receipt);
 if(t.state==='reviewed'&&Date.now()-data.reviewed>=3600000)
  return {id:t.id,state:'reconcile',expires:t.expires,summary:'Your review expired. Ask your assistant to refresh the account review before accepting.'};
 return {id:t.id,state:t.state,expires:t.expires,summary:data.summary};
}
export function transfer(db:DB,p:Profile,c:Campaign,action:string,b:Body){
 c=campaign(db,p,c.id);
 const now=Date.now(),r=run(db,c.runId),owner=digest(p.ownerSubject);
 requireThat(c.revision===b.revision && r && r.revision===c.revision && jobAuthorized(p,c,r) && r.status===c.status,'Use the current approved plan.',409);
 const job=JSON.parse(r.job);
 requireThat(job.controller===owner && job.command==='install','Choose a plan you approved.',403);
 if(action==='transfer'||action==='accept')requireResponder(p,job);
 if(action==='transfer'){
  requireNativeResponder(p);
  requireThat(JSON.parse(r.bindings).fragment,'Save the original approved page before transferring installation.',409);
  requireThat(JSON.parse(r.kit).length===4,'Finish the four approved ads before handing off installation. You can still download instructions.',409);
  requireThat(!r.fence&&r.untilMs<now&&c.status!=='Building','Wait for the installer to finish its current work.',409);
  if(locked(db,c.id)){
   const open=db.prepare("SELECT * FROM ats_transfer WHERE campaign=? AND revision=? AND state='open'").get(c.id,c.revision) as Transfer|undefined;
   requireThat(open&&open.digest===job.planDigest&&open.expires>now,'Finish your transfer first.',409);
   const prior=JSON.parse(open.receipt);
   requireThat(prior.owner===owner&&prior.runId===r.id&&prior.workspaceId===c.workspace,'Owner changed. Contact support.',403);
   return {transferId:open.id,campaignId:c.id};
  }
  const id=uid();
  db.prepare("INSERT INTO ats_transfer VALUES(?,?,?,?,?,'open',?)").run(id,c.id,c.revision,job.planDigest,now+86400000,JSON.stringify({owner,runId:r.id,workspaceId:c.workspace}));
  return {transferId:id,campaignId:c.id};
 }
 const receipt=b.receipt as Body|undefined;
 const id=field(action==='import'?receipt?.transferId:b.transferId);
 const t=db.prepare('SELECT * FROM ats_transfer WHERE id=? AND campaign=? AND revision=?').get(id,c.id,c.revision) as Transfer|undefined;
 requireThat(t && t.digest===job.planDigest,'This handoff does not match your plan.',409);
 const data=JSON.parse(t.receipt);
 requireThat(data.owner===owner&&data.runId===r.id&&data.workspaceId===c.workspace,'Owner changed. Contact support.',403);
 if(action==='import'||(action==='reconcile'&&!data.canceled))requireResponder(p,job);
 if(action==='import'){
  const raw=JSON.stringify(receipt);
  requireThat(receipt && Buffer.byteLength(raw)<=65536 && Object.keys(receipt).every(k=>returnKeys.has(k))
   && safeReturn(receipt),'Use the original return file.');
  const importId=field(receipt.importId);
  if(data.importId===importId && (data.hash===digest(raw)||isDeepStrictEqual(data.receipt,receipt)))return {campaignId:c.id};
  requireThat(t.state==='open' && t.expires>now && receipt.schema==='ad-to-text.return.v1' && receipt.mode==='transfer'
   && receipt.workspaceId===c.workspace && receipt.runId===r.id && receipt.revision===c.revision && receipt.locationId===p.locationId && receipt.companyId===p.companyId && receipt.campaignId===c.id && receipt.planDigest===t.digest,'This return file is expired or belongs to a different plan.',409);
  requireThat(['operations','outcomes','unresolved','evidenceRefs'].every(k=>Array.isArray(receipt[k]))&&receipt.resourceBindings && typeof receipt.resourceBindings==='object'&&!Array.isArray(receipt.resourceBindings),'Missing installation details.');
  const resources=receipt.resourceBindings as Body;
  requireThat(Object.entries(resources).every(([k,v])=>bindingKeys.has(k)&&typeof v==='string'
   && (k!=='url'||(safeHttps(v)&&v==='https://'+p.domain+job.answers.path))),'Use the original return file.');
  requireOwnedResources(db,c,resources);
  requireThat(!db.prepare("SELECT 1 FROM ats_transfer WHERE campaign=? AND json_extract(receipt,'$.importId')=?").get(c.id,importId),'This file has already been used.',409);
  db.prepare("UPDATE ats_transfer SET state='reconcile',receipt=? WHERE id=?").run(JSON.stringify({...data,receipt,hash:digest(raw),importId}),id);
 }else if(action==='cancel-transfer'){
  requireThat(t.state!=='closed','This handoff is closed.',409);
  db.prepare("UPDATE ats_transfer SET state='reconcile',receipt=? WHERE id=?").run(JSON.stringify({...data,canceled:true,summary:'Confirm all outside work has stopped.'}),id);
 }else if(action==='reconcile'){
  requireThat((t.state==='reconcile'||t.state==='reviewed') && b.planDigest===t.digest && b.locationId===p.locationId && b.externalStopped===true && b.pending===0,'Remote review is incomplete.');
  const evidence=b.evidence as Body;
  requireThat(safeReturn(evidence),'Use redacted review references.');
  for(const key of ['folder','owner','definitions','publication','appointment','outcomes','intents'])field(evidence?.[key]);
  const observed=b.observed as Body;
  const bindings:Record<string,string>={};
  if(!data.canceled){
   requireThat(observed && b.matches===true && data.receipt.unresolved.length===0,'Resolve the differences before importing.');
   for(const k of reviewedKeys){
    const v=field(observed[k]);
    requireThat(data.receipt.resourceBindings[k]===v && (k==='url'?safeHttps(v)&&v==='https://'+p.domain+job.answers.path:/^[a-zA-Z0-9_-]+$/.test(v)),'The saved installation differs from the file.');
    bindings[k]=v;
   }
  }else requireThat(b.unchanged===true,'Restore the prior resources before canceling.');
  if(!data.canceled)requireOwnedResources(db,c,bindings);
  if(t.state==='reviewed'&&now-data.reviewed<3600000){
   requireThat(isDeepStrictEqual(data.evidence,evidence)&&isDeepStrictEqual(data.bindings,bindings),'Remote review changed.',409);
   return {campaignId:c.id};
  }
  const summary=data.canceled?'Outside work has stopped. Resume your saved plan.':'The reviewed page is '+bindings.url+'. Accept to continue.';
  db.prepare("UPDATE ats_transfer SET state='reviewed',receipt=? WHERE id=?").run(JSON.stringify({...data,evidence,bindings,summary,reviewed:now}),id);
 }else{
  if(action==='accept'&&t.state==='closed'&&(data.canceled||job.adoptionId===id))return {campaignId:c.id};
  requireThat(action==='accept'&&t.state==='reviewed'&&now-data.reviewed<3600000,'Ask for a fresh account review.',409);
  if(!data.canceled){
   requireNativeResponder(p);
   const renewal=job.adoptionOnly&&job.adoptionId===id;
   if(renewal)requireThat(!r.fence&&r.untilMs<now&&!c.live&&c.status==='Needs attention'&&
     job.expires<=data.reviewed&&data.reviewed<=now,'Ask for a fresh account review.',409);
   requireOwnedResources(db,c,data.bindings);
   requireThat(JSON.parse(r.bindings).fragment,'The original approved page is missing. Reconcile it before adoption.',409);
   db.prepare("UPDATE ats_campaign SET live=NULL WHERE id=?").run(c.id);
   db.prepare("UPDATE ats_owner SET owner='human',acquired=? WHERE campaign=? AND owner IN ('native_ghl','openclaw_inbound')").run(now,c.id);
   const previous=JSON.parse(r.bindings);
   // A replacement installation needs fresh page provenance and workflow proof.
   for(const key of ['pageTaskId','skill44Receipt','workflowDigest','pageContentDigest','agentName','responderDigest','workflowApi','workflowDriver'])delete previous[key];
   // Acceptance grants a short adoption window for this reviewed plan only.
   // Never renew the initial media or installation authorization.
   db.prepare('UPDATE ats_run SET job=? WHERE id=?').run(JSON.stringify({...job,
     originalExpiry:job.originalExpiry??job.expires,expires:now+3600000,adoptionOnly:true,
     ...(renewal?{adoptionCycle:uid()}:{}),adoptionId:id,adoptedAt:now}),r.id);
   db.prepare("UPDATE ats_run SET bindings=?,status='Needs attention',dirty=1,issue=? WHERE id=?").run(JSON.stringify({...previous,...data.bindings,transferId:id,imported:true,published:false}),'Retry within one hour to check the approved installation and reopen enrollment.',r.id);
   db.prepare("UPDATE ats_campaign SET status='Needs attention' WHERE id=?").run(c.id);
  }
  db.prepare("UPDATE ats_transfer SET state='closed' WHERE id=?").run(id);
 }
 return {campaignId:c.id};
}
