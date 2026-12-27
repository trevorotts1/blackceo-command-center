import './_isolated-db';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {transfer} from '../../src/lib/ad-to-text/transfer';
import Database from 'better-sqlite3';
import {reportRoutes,requireRoute} from '../../src/lib/ad-to-text/receiver';
import {campaign,create,setup,digest,type Profile} from '../../src/lib/ad-to-text/store';
import {bindingDigest,command,draft,lease,list,progress,submit,requireOwnedResources} from '../../src/lib/ad-to-text/jobs';
import {incoming,register,results,outcome} from '../../src/lib/ad-to-text/events';

import {deployment} from '../../src/lib/ad-to-text/deployment';
import {sync} from '../../src/lib/ad-to-text/sync';

const p:Profile={conversationResponder:'native_ghl',enabled:true,permissionRevision:'first',pilotOnly:false,tenantId:'sample-tenant',commandOrigin:'https://private.example',companyId:'example',ownerSubject:'owner',ownerChatId:'private',workspaceId:'sales',
 locationId:'demo',installationId:'local',domain:'page.example',lines:['+12025550123'],calendars:[],
 companyName:'Example',locationName:'Demo',guideBase:'',publicBase:'https://visits.example/api/ad-to-text'};
const approvals={plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false};
function fixture(){
 const db=setup(new Database(':memory:'));
 const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
  nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
  draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
 return {db,c,request:{revision:c.revision,approvals,capCents:0}};
}
function publish(db:ReturnType<typeof setup>,route:{workflowApi?:string;workflowDriver?:string}={}, profile:Profile=p){
 const {job,fence}=lease(db,profile);
 const refs={runId:job.runId,fence};
 db.prepare('DELETE FROM ats_routes').run();
 assert.throws(()=>requireRoute(db,profile,job));
 reportRoutes(db,profile,{pilot:profile.pilotOnly,contactDigest:digest(JSON.stringify([...(profile.pilotContactIds||[])].sort())),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}
 ]});
 assert.throws(()=>requireRoute(db,profile,{...job,revision:job.revision+1}));
 const bindings={...route,funnelId:'funnel',funnelFolderId:'folder',stepId:'step',pageId:'page',workflowId:'workflow',agentId:'agent',
   workflowDigest:'workflow-digest',pageContentDigest:'page-digest',skill44Receipt:'receipt',url:'https://'+profile.domain+job.answers.path};
 const prepare=job.command==='install'?'deployment-prepare':'deployment-resume-ready';
 for(const operation of [prepare,'deployment-open']){
  deployment(db,profile,{...refs,operation,mode:'mutate',key:operation,bindings});
 }
 assert.equal(campaign(db,profile,job.campaignId).live,null);
 progress(db,profile,{...refs,eventId:'publish',bindings:{...bindings,published:true},final:'Published'});
 return job;
}
describe('Ad to Text control plane',()=>{
 it('restarts only distinct eligible pilot messages in the same owned conversation',()=>{
  const pilot={...p,pilotOnly:true,pilotEveryMessage:true,pilotContactIds:['person']};
  const {db,c}=fixture();
  const answers={...JSON.parse(c.answers),reentry:'pilot-every-message'};
  draft(db,c,{revision:c.revision,answers,step:1});
  const current=campaign(db,p,c.id);
  assert.throws(()=>submit(db,current,p,{revision:current.revision,approvals,capCents:0}));
  assert.throws(()=>submit(db,current,{...pilot,pilotContactIds:['person','other']},{revision:current.revision,approvals,capCents:0}));
  submit(db,current,pilot,{revision:current.revision,approvals,capCents:0});
  const job=publish(db,{},pilot),code=c.prefix+'-A-6QX9T4K2MP';
  register(db,pilot,{visitScope:job.visitScope,origin:'https://page.example',code});
  const event={atMs:Date.now(),campaignId:c.id,revision:current.revision,locationId:p.locationId,contactId:'person',messageId:'one',conversationId:'thread',channel:'SMS',body:code,direction:'inbound',to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none',pilot:true};
  assert.equal(incoming(db,pilot,event).decision,'claimed');
  assert.equal(incoming(db,pilot,event).duplicate,true);
  assert.equal(incoming(db,pilot,{...event,messageId:'unproven',owner:'native_ghl'}).decision,'record-only');
  assert.equal(incoming(db,pilot,{...event,messageId:'wrong-bot',owner:'native_ghl',activeAgentId:'another-agent'}).decision,'record-only');
  const restarted=incoming(db,pilot,{...event,messageId:'two',owner:'native_ghl',activeAgentId:'agent'});
  assert.equal(restarted.decision,'claimed');
  assert.equal(restarted.pilotRestart,true);
  const receipt=db.prepare("SELECT eventId,data FROM ats_events WHERE runId=? AND json_extract(data,'$.enrollmentOpen')=1").get(job.runId) as {eventId:string;data:string};
  db.prepare('UPDATE ats_events SET data=? WHERE runId=? AND eventId=?').run(JSON.stringify({...JSON.parse(receipt.data),bindingDigest:'tampered'}),job.runId,receipt.eventId);
  assert.equal(incoming(db,pilot,{...event,messageId:'bad-proof',owner:'native_ghl',activeAgentId:'agent'}).decision,'record-only');
  db.prepare('UPDATE ats_events SET data=? WHERE runId=? AND eventId=?').run(receipt.data,job.runId,receipt.eventId);
  assert.equal(incoming(db,pilot,{...event,messageId:'three',owner:'human'}).decision,'record-only');
  assert.equal(incoming(db,pilot,{...event,messageId:'four',owner:'native_ghl',conversationId:'another'}).decision,'record-only');
  assert.throws(()=>incoming(db,pilot,{...event,messageId:'five',contactId:'outside'}));
  assert.equal(incoming(db,pilot,{...event,messageId:'six',owner:'native_ghl',to:'+12025550124'}).decision,'ignore');
  db.prepare("UPDATE ats_owner SET campaign='unrelated' WHERE location=? AND contact=?").run(p.locationId,'person');
  assert.equal(incoming(db,pilot,{...event,messageId:'seven',owner:'native_ghl'}).decision,'record-only');
 });
 it('isolates workspace and rejects a stale draft',()=>{
  const {db,c}=fixture();
  assert.throws(()=>campaign(db,{...p,workspaceId:'other'},c.id));
  assert.throws(()=>draft(db,c,{revision:0,answers:{},step:1}));
 });
 it('refuses spend without approval, returns one receipt and fences another worker',()=>{
  const {db,c,request}=fixture();
  assert.throws(()=>submit(db,c,p,{...request,capCents:99}));
  const {runId}=submit(db,c,p,request);
  assert.equal(submit(db,campaign(db,p,c.id),p,request).runId,runId);
  lease(db,p);
  assert.equal(lease(db,p).job,null);
  assert.throws(()=>progress(db,p,{runId,fence:'wrong',eventId:'old'}));
 });
 it('counts a real inbound only once and keeps history out of enrollment',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db);
  const code=c.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
  assert.equal(results(db,c,new URLSearchParams()).totals.leads,0);
  const event={atMs:Date.now(),campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',messageId:'first',
    conversationId:'thread',channel:'SMS',body:'Question '+code,direction:'inbound',to:p.lines[0],replyPermitted:true,
    suppressed:false,optOut:false,owner:'none',pilot:false};
  assert.equal(incoming(db,p,event).decision,'claimed');
  assert.equal(incoming(db,p,event).decision,'ignore');
  assert.equal(incoming(db,p,{...event,messageId:'past',historical:true,atMs:Date.now()}).decision,'record-only');
  assert.equal(results(db,c,new URLSearchParams()).totals.leads,1);
 });
 it('does not issue or renew a lease after the grant changes',()=>{
  const {db,c,request}=fixture();
  const {runId}=submit(db,c,p,request);
  const {fence}=lease(db,p);
  for(const stale of [{permissionRevision:'other'},{installationId:'new'},{ownerSubject:'other'},{pilotOnly:true},{enabled:false}]){
   assert.throws(()=>progress(db,{...p,...stale},{runId,fence,eventId:'refresh'}));
  }
  db.prepare('UPDATE ats_run SET untilMs=0 WHERE id=?').run(runId);
  assert.equal(lease(db,{...p,permissionRevision:'other'}).job,null);
  assert.equal(campaign(db,p,c.id).status,'Needs attention');
 });
 it('prevents progress from fabricating gate receipts, page provenance or transfer authority',()=>{
  const {db,c,request}=fixture();
  const {runId}=submit(db,c,p,request);
  const {fence}=lease(db,p);
  for(const body of [{eventId:'gate::deployment-open'},{bindings:{imported:true}},{bindings:{pageTaskId:'injected'}},{final:'Published'}]){
   assert.throws(()=>progress(db,p,{runId,fence,eventId:'fake',...body}));
  }
  assert.equal(campaign(db,p,c.id).live,null);
 });
 it('carries the managed workflow driver to the replacement without inferring a legacy driver',()=>{
  for(const route of [{workflowApi:'managed',workflowDriver:'skill44-draft'},{workflowApi:'managed'},{workflowApi:'v3'}]){
   const {db,c,request}=fixture();
   submit(db,c,p,request);
   publish(db,route);
   command(db,p,{command:'edit',campaignId:c.id,revision:c.revision});
   const next=campaign(db,p,c.id);
   submit(db,next,p,{...request,revision:next.revision});
   const {job}=lease(db,p);
   assert.equal(job.bindings.workflowId,'workflow');
   assert.equal(job.bindings.workflowApi,route.workflowApi);
   assert.equal(job.bindings.workflowDriver,route.workflowDriver);
   assert.equal(Object.hasOwn(job.bindings,'workflowDriver'),Object.hasOwn(route,'workflowDriver'));
   assert.equal(job.bindings.skill44Receipt,undefined);
   assert.equal(job.bindings.published,undefined);
  }
 });
 it('binds the driver to deployment gates and refuses a driver change during a hold',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  publish(db,{workflowApi:'managed',workflowDriver:'skill44-draft'});
  command(db,p,{command:'pause',campaignId:c.id,revision:c.revision});
  const {job,fence}=lease(db,p);
  const {workflowDriver,...legacy}=job.bindings;
  assert.equal(workflowDriver,'skill44-draft');
  assert.notEqual(bindingDigest(legacy),bindingDigest(job.bindings));
  assert.throws(()=>bindingDigest({...job.bindings,workflowApi:'v3'}));
  assert.throws(()=>bindingDigest({...job.bindings,workflowDriver:'unknown'}));
  assert.throws(()=>deployment(db,p,{runId:job.runId,fence,bindings:legacy,operation:'deployment-hold',mode:'mutate',key:'hold'}));
  assert.throws(()=>progress(db,p,{runId:job.runId,fence,eventId:'change',bindings:{workflowDriver:null}}));
 });
 it('does not retrofit a managed driver on an older pause operation',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  publish(db,{workflowApi:'managed'});
  command(db,p,{command:'pause',campaignId:c.id,revision:c.revision});
  const {job,fence}=lease(db,p);
  assert.throws(()=>progress(db,p,{runId:job.runId,fence,eventId:'add',bindings:{workflowDriver:'skill44-draft'}}));
 });
 it('discards both prior and externally supplied workflow drivers during adoption',()=>{
  const {db,c,request}=fixture();
  const {runId}=submit(db,c,p,request);
  const {job,fence}=lease(db,p);
  progress(db,p,{runId,fence,eventId:'saved',bindings:{fragment:'<section>Demo</section>',
   workflowApi:'managed',workflowDriver:'skill44-draft'},kit:['A','B','C','D'].map(variant=>({variant})),final:'Built'});
  const {transferId}=transfer(db,p,c,'transfer',request);
  const resources={funnelFolderId:'funnels',mediaFolderId:'media',workflowFolderId:'workflows',funnelId:'funnel',
   stepId:'step',pageId:'page',agentId:'agent',workflowId:'workflow',url:'https://'+p.domain+job.answers.path,
   workflowApi:'managed',workflowDriver:'external'};
  const receipt={schema:'ad-to-text.return.v1',mode:'transfer',transferId,importId:'return',companyId:c.company,
   locationId:c.location,workspaceId:c.workspace,runId,campaignId:c.id,revision:c.revision,planDigest:job.planDigest,
   operations:[],outcomes:[],unresolved:[],evidenceRefs:[],resourceBindings:resources};
  transfer(db,p,c,'import',{...request,receipt});
  transfer(db,p,c,'reconcile',{...request,transferId,planDigest:job.planDigest,locationId:c.location,
   externalStopped:true,pending:0,matches:true,observed:resources,evidence:{folder:'f',owner:'o',definitions:'d',
   publication:'p',appointment:'a',outcomes:'result',intents:'i'}});
  transfer(db,p,c,'accept',{...request,transferId});
  command(db,p,{command:'retry',campaignId:c.id,revision:c.revision});
  const adopted=lease(db,p).job;
  assert.equal(adopted.bindings.workflowId,'workflow');
  assert.equal(adopted.bindings.workflowApi,undefined);
  assert.equal(adopted.bindings.workflowDriver,undefined);
 });
 it('keeps original attribution through a pause and a scoped resume',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const first=publish(db);
  command(db,p,{command:'pause',campaignId:c.id,revision:c.revision});
  const {job,fence}=lease(db,p);
  const held={runId:job.runId,fence,bindings:{...job.bindings,published:false}};
  deployment(db,p,{...held,operation:'deployment-hold',mode:'mutate',key:'hold'});
  progress(db,p,{...held,final:'Paused',eventId:'pause'});
  command(db,p,{command:'resume',campaignId:c.id,revision:c.revision+1});
  const resumed=publish(db);
  assert.equal(resumed.revision,first.revision);
  const code=c.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:first.visitScope,origin:'https://page.example',code});
  const event={locationId:c.location,campaignId:c.id,revision:first.revision,atMs:Date.now(),messageId:'first',
    conversationId:'thread',contactId:'one',body:code,to:p.lines[0],channel:'SMS',direction:'inbound',
    suppressed:false,optOut:false,owner:'none',pilot:false,replyPermitted:true};
  assert.equal(incoming(db,p,{...event,atMs:first.approvedAt-10}).decision,'ignore');
  assert.equal(incoming(db,p,{...event,observationOnly:true}).decision,'ignore');
  assert.equal(incoming(db,p,event).decision,'claimed');
  assert.equal(incoming(db,p,{...event,messageId:'second',contactId:'two'}).decision,'review');
  const reported={...event,confirmed:true,kind:'qualified',objectId:'item',eventId:'qualified'};
  assert.equal(outcome(db,p,reported).accepted,true);
  assert.deepEqual(outcome(db,p,reported),{accepted:false,duplicate:true});
  assert.throws(()=>outcome(db,p,{...reported,contactId:'other'}));
 });
 it('keeps reconciliation cursors inside the chosen location, workspace, provider and cohort',()=>{
  const {db,c}=fixture();
  const body={campaignId:c.id,provider:'ghl',locationId:p.locationId,pilot:false,action:'advance',
    previous:null,cursor:'captured',evidenceRef:'readback',acknowledged:true,state:'ok'};
  assert.deepEqual(sync(db,p,body),{cursor:'captured'});
  assert.throws(()=>sync(db,p,body));
  assert.throws(()=>sync(db,p,{...body,action:'read',pilot:true}));
  assert.throws(()=>sync(db,{...p,workspaceId:'other'},{...body,action:'read'}));
  assert.deepEqual(sync(db,p,{...body,action:'read',provider:'other'}),{cursor:null});
 });
 it('rejects another campaign’s native resource IDs even in one workspace',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  publish(db);
  const other=create(db,p);
  assert.throws(()=>requireOwnedResources(db,other,{agentId:'agent'}));
  assert.throws(()=>requireOwnedResources(db,other,{workflowId:'workflow'}));
  assert.doesNotThrow(()=>requireOwnedResources(db,other,{funnelFolderId:'folder'}));
 });
 it('rejects altered workspace or run on an otherwise matching transfer receipt',()=>{
  const {db,c,request}=fixture();
  const {runId}=submit(db,c,p,request);
  const {job,fence}=lease(db,p);
  progress(db,p,{runId,fence,eventId:'saved',bindings:{fragment:'<section>Demo</section>'},
   kit:['A','B','C','D'].map(variant=>({variant})),final:'Built'});
  const {transferId}=transfer(db,p,c,'transfer',request);
  const receipt={schema:'ad-to-text.return.v1',mode:'transfer',transferId,importId:'one',companyId:c.company,
    locationId:c.location,workspaceId:c.workspace,runId,campaignId:c.id,revision:c.revision,planDigest:job.planDigest,
    operations:[],outcomes:[],unresolved:[],evidenceRefs:[],resourceBindings:{}};
  for(const change of [{workspaceId:'foreign'},{runId:'different'},{revision:10},{planDigest:'stale'}]){
   assert.throws(()=>transfer(db,p,c,'import',{...request,receipt:{...receipt,...change}}));
  }
  const imported=transfer(db,p,c,'import',{...request,receipt});
  assert.deepEqual(transfer(db,p,c,'import',{...request,receipt}),imported);
  assert.throws(()=>command(db,p,{command:'retry',campaignId:c.id,revision:c.revision}));
 });
 it('blocks unlisted, missing and unconfigured pilot contacts before changing any record',()=>{
  const {db,c}=fixture();
  const pilot={...p,pilotOnly:true,pilotContactIds:['approved-fixture']};
  const event={campaignId:c.id,revision:c.revision,locationId:c.location,pilot:true,atMs:Date.now(),
   eventId:'outcome',objectId:'item',messageId:'inbound',conversationId:'thread',kind:'qualified',
   confirmed:true,body:'STOP',suppressed:true,direction:'inbound',channel:'SMS',to:p.lines[0]};
  const before=db.prepare('SELECT total_changes() AS total').get();
  for(const send of [incoming,outcome]){
   assert.throws(()=>send(db,pilot,event));
   assert.throws(()=>send(db,pilot,{...event,contactId:'unlisted'}));
   assert.throws(()=>send(db,{...pilot,pilotContactIds:undefined},{...event,contactId:'approved-fixture'}));
   assert.throws(()=>send(db,pilot,{...event,historical:true,contactId:'unlisted'}));
  }
  assert.deepEqual(db.prepare('SELECT total_changes() AS total').get(),before);
 });
 it('binds pilot approval to membership without exposing contact IDs',()=>{
  const {db,c,request}=fixture();
  const pilot={...p,pilotOnly:true,pilotContactIds:['fixture-alpha','fixture-beta']};
  assert.throws(()=>submit(db,c,{...pilot,pilotContactIds:[]},request));
  const {runId}=submit(db,c,pilot,request);
  const {job,fence}=lease(db,{...pilot,pilotContactIds:['fixture-beta','fixture-alpha']});
  assert.match(job.pilotContactDigest,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify([job,list(db,pilot,c.id,'fixture-csrf')]),/fixture-alpha|fixture-beta/);
  assert.throws(()=>progress(db,{...pilot,pilotContactIds:['fixture-beta']},{runId,fence,eventId:'refresh'}));
  const event={campaignId:c.id,locationId:c.location,pilot:true,contactId:'fixture-alpha',atMs:Date.now(),
   eventId:'e1',objectId:'o1',conversationId:'thread',kind:'qualified',confirmed:true};
  assert.deepEqual(outcome(db,pilot,event),{accepted:false,review:true});
 });
});

describe('signed conversation responder is independent of SMS transport',()=>{
 it('declines new assignments when unknown, malformed, external or a forged request, including pilot profiles',()=>{
  const {db,c,request}=fixture();
  for(const setting of [undefined,'openclaw','crm_sender_pro','unknown','NATIVE_GHL','native_ghl ',['native_ghl']]){
   const profile={...p,conversationResponder:setting,pilotOnly:true,pilotContactIds:['person'],pilotEveryMessage:true} as Profile;
   const body={...request,conversationResponder:'native_ghl',provider:'ghl'};
   assert.throws(()=>submit(db,c,profile,body),/existing conversation responder/);
  }
  assert.equal(campaign(db,p,c.id).status,'Draft');
  assert.equal(db.prepare('SELECT 1 FROM ats_run').get(),undefined);
  assert.equal(db.prepare('SELECT 1 FROM ats_owner').get(),undefined);
  db.close();
 });
 it('does not lease, transfer or publish an earlier native assignment under a changed profile',()=>{
  const {db,c,request}=fixture();
  const {runId}=submit(db,c,p,request);
  const external:Profile={...p,conversationResponder:'openclaw'};
  assert.equal(lease(db,external).job,null);
  const {job,fence}=lease(db,p);
  assert.equal(job.runId,runId);
  assert.throws(()=>progress(db,external,{runId,fence,eventId:'attempt',final:'Published'}),/existing conversation responder/);
  assert.throws(()=>deployment(db,external,{runId,fence,operation:'deployment-prepare',mode:'mutate',key:'attempt'}),/existing conversation responder/);
  assert.throws(()=>transfer(db,external,c,'transfer',{revision:c.revision}),/existing conversation responder/);
  assert.equal(campaign(db,p,c.id).live,null);
  db.close();
 });
 it('keeps attribution without stealing replies and preserves suppression and pause',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db);
  const code=c.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
  const event={atMs:Date.now(),campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',conversationId:'thread',channel:'SMS',body:code,direction:'inbound',to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none',pilot:false,provider:'ghl'};
  for(const conversationResponder of ['openclaw','crm_sender_pro',undefined] as const){
   for(const messageTypeId of [2,20]){
    const response=incoming(db,{...p,conversationResponder},{...event,messageTypeId,messageId:'test-'+conversationResponder+'-'+messageTypeId,conversationResponder:'native_ghl'});
    assert.equal(response.decision,'record-only');
   }
  }
  assert.equal(incoming(db,p,{...event,messageId:'conflict',activeAgentId:'other'}).decision,'record-only');
  assert.equal(incoming(db,p,{...event,messageId:'owned',owner:'openclaw'}).decision,'record-only');
  assert.equal(db.prepare('SELECT 1 FROM ats_owner').get(),undefined);
  assert.equal(incoming(db,p,{...event,messageId:'allowed',messageTypeId:20}).decision,'claimed');
  const external:Profile={...p,conversationResponder:'crm_sender_pro'};
  incoming(db,external,{...event,body:'STOP',messageId:'optout'});
  assert.equal((db.prepare('SELECT owner FROM ats_owner').get() as {owner:string}).owner,'suppressed');
  command(db,external,{command:'pause',campaignId:c.id,revision:c.revision});
  assert.equal(campaign(db,p,c.id).live,null);
  assert.equal(lease(db,external).job.command,'pause');
  db.close();
 });
});
