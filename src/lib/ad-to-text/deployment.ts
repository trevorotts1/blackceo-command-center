import {external,requireResponder,verifyResponderBindings} from './responder-binding';
import {requireRoute} from './receiver';
import { type Profile,type DB,campaign,run,requireThat } from './store';
import {type Body,jobAuthorized,requireManagedApproval,requireTemplateBinding,locked,gateKey,bindingDigest,requireOwnedResources,switchingOn} from './jobs';
import { field } from './events';

export function deployment(db:DB,p:Profile,b:Body){
 const r=run(db,field(b.runId)),now=Date.now();
 requireThat(r && r.fence && r.fence===b.fence && r.untilMs>now && r.status==='Building','Work session expired.',409);
 const c=campaign(db,p,r.campaign),job=JSON.parse(r.job);
 requireThat(c.runId===r.id && c.revision===r.revision && c.status==='Building' &&
   !locked(db,c.id) && jobAuthorized(p,c,r) && (job.command!=='install'||job.expires>now),
   'Installer changed or approval expired.',409);
 const name=field(b.operation),key=field(b.key);
 const possible:Record<string,string[]>={
  install:['deployment-prepare','deployment-open'],resume:['deployment-resume-ready','deployment-open'],
  pause:['deployment-hold'],archive:['deployment-hold','deployment-archive'],
  restore:['deployment-hold','deployment-restore'],rollback:['deployment-hold']
 };
 requireThat(possible[job.command]?.includes(name),'Wrong deployment action.',409);
 requireThat(b.mode==='observe'||b.mode==='mutate','Invalid mode.');
 if(b.mode==='mutate'&&(job.command==='install'||job.command==='resume'))requireResponder(p,job);
 const bindings=b.bindings as Body;
 requireThat(bindings && typeof bindings==='object'&&!Array.isArray(bindings),'Missing resource evidence.');
 requireTemplateBinding(job,bindings,true);
 verifyResponderBindings(job,bindings);
 const fingerprint=bindingDigest(bindings);
 requireOwnedResources(db,c,bindings);
 const saved=JSON.parse(r.bindings);
 requireThat(bindings.url==='https://'+p.domain+job.answers.path,'Wrong page address.',409);
 if(job.command!=='install'){
  requireThat(bindingDigest(job.bindings)===fingerprint,'The approved deployment changed.',409);
 }else if(job.adoptionOnly){
  requireThat(saved.imported===true&&saved.transferId===job.adoptionId&&
    ['pageId','funnelId','funnelFolderId','mediaFolderId','workflowFolderId','stepId','agentId','workflowId','url']
      .every(k=>saved[k]&&saved[k]===bindings[k]),'The imported installation changed.',409);
 }
 const id=gateKey(r,name);
 const prior=db.prepare('SELECT data FROM ats_events WHERE runId=? AND eventId=?').get(r.id,id) as {data:string}|undefined;
 if(['deployment-prepare','deployment-resume-ready','deployment-open'].includes(name))requireRoute(db,p,job);
 if(prior||b.mode==='mutate')requireManagedApproval(db,p,r,job);
 if(b.mode==='mutate'&&['deployment-prepare','deployment-resume-ready'].includes(name))switchingOn(db,c.id,r.id);
 if(prior){
  const receipt=JSON.parse(prior.data);
  requireThat(receipt.operationKey===key&&receipt.bindingDigest===fingerprint,'Deployment intent changed.',409);
  return {receipt};
 }
 if(b.mode==='observe')return {receipt:null};

 const receipt:Body={id:c.id,locationId:p.locationId,campaignId:c.id,revision:job.revision,operationKey:key,bindingDigest:fingerprint};
 const approved=job.approvals.publish===true && p.lines.includes(job.number) &&
  p.domain===job.answers.domain && (job.command!=='install'||job.expires>now);
 if(name==='deployment-prepare'||name==='deployment-resume-ready'||name==='deployment-open'){
  requireThat(approved && job.visitScope && job.publicBase===p.publicBase && bindings?.skill44Receipt &&
    bindings.workflowId && bindings.workflowDigest && (external(job.conversationResponder)||bindings.agentId) && bindings.pageId &&
    bindings.url==='https://'+p.domain+job.answers.path,'Confirm workflow, page and line before activation.',409);
 }
 if(name==='deployment-open'){
  const prerequisite=gateKey(r,job.command==='install'?'deployment-prepare':'deployment-resume-ready');
  const prepared=db.prepare('SELECT data FROM ats_events WHERE runId=? AND eventId=?').get(r.id,prerequisite) as {data:string}|undefined;
  requireThat(!c.live && prepared && JSON.parse(prepared.data).bindingDigest===fingerprint,'Hold enrollment before opening.',409);
  // Authorization receipt only. The final Published transaction commits live
  // after checking this receipt against the exact native identities.
  receipt.enrollmentOpen=true;
 }else{
  db.prepare('UPDATE ats_campaign SET live=NULL WHERE id=?').run(c.id);
  receipt.enrollmentOpen=false;
  if(name==='deployment-prepare'){
   Object.assign(receipt,{eligibleRouteBound:true,trafficHeld:true,registrationReady:true});
   // The worker can switch on the provider before its final progress report.
   // Save only validated resource identifiers, never the submitted payload.
   const keys=['funnelId','funnelFolderId','mediaFolderId','stepId','pageId','workflowId','workflowFolderId',
    'url','pageContentDigest','workflowDigest','skill44Receipt','workflowApi','workflowDriver',
    ...(external(job.conversationResponder)?['conversationResponder','responderDigest']:['agentId'])];
   const target=Object.fromEntries(keys.filter(k=>typeof bindings[k]==='string').map(k=>[k,bindings[k]]));
   db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(r.id,gateKey(r,'pause-target'),JSON.stringify(target),now);
  }
  if(name==='deployment-resume-ready')Object.assign(receipt,{sameRevision:true,permissionCurrent:true});
  if(name==='deployment-archive'||name==='deployment-restore'){
   requireThat(db.prepare('SELECT 1 FROM ats_events WHERE runId=? AND eventId=?').get(r.id,gateKey(r,'deployment-hold')),
    'Confirm the hold first.',409);
   receipt.archived=name==='deployment-archive';
  }
 }
 db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(r.id,id,JSON.stringify(receipt),now);
 return {receipt};
}
