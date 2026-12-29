import './_isolated-db';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {reportRoutes} from '../../src/lib/ad-to-text/receiver';
import {campaign,create,setup,digest,type Profile} from '../../src/lib/ad-to-text/store';
import {command,lease,list,progress,submit} from '../../src/lib/ad-to-text/jobs';
import {automations,incoming,register} from '../../src/lib/ad-to-text/events';
import {deployment} from '../../src/lib/ad-to-text/deployment';

const p:Profile={conversationResponder:'native_ghl',enabled:true,permissionRevision:'first',pilotOnly:false,tenantId:'sample-tenant',
 commandOrigin:'https://private.example',companyId:'example',ownerSubject:'owner',ownerChatId:'private',workspaceId:'sales',
 locationId:'demo',installationId:'local',domain:'page.example',lines:['+12025550123'],calendars:[],
 companyName:'Example',locationName:'Demo',guideBase:'',publicBase:'https://visits.example/api/ad-to-text'};

// Published, with one contact already assigned to the bot.
function published(){
 const db=setup(new Database(':memory:'));
 const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
  nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
  draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
 submit(db,c,p,{revision:c.revision,capCents:0,
  approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
 const {job,fence}=lease(db,p,{namePolicyVersion:'2'});
 reportRoutes(db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
 const bindings={funnelId:'funnel',funnelFolderId:'folder',stepId:'step',pageId:'page',workflowId:'workflow',agentId:'agent',
  workflowDigest:'workflow-digest',pageContentDigest:'page-digest',skill44Receipt:'receipt',fragment:'<section></section>',
  url:'https://'+p.domain+job.answers.path};
 for(const operation of ['deployment-prepare','deployment-open'])
  deployment(db,p,{runId:job.runId,fence,operation,mode:'mutate',key:operation,bindings});
 progress(db,p,{runId:job.runId,fence,eventId:'publish',bindings:{...bindings,published:true},
  kit:['A','B','C','D'].map(variant=>({variant})),final:'Published'});
 const code=job.prefix+'-A-6QX9T4K2MP';
 register(db,p,{visitScope:job.visitScope,origin:'https://'+p.domain,code});
 let n=0;
 const text=(extra:Record<string,unknown>={})=>incoming(db,p,{campaignId:c.id,revision:job.revision,locationId:p.locationId,
  contactId:'person',conversationId:'thread',provider:'ghl',pilot:false,atMs:Date.now(),messageId:'message-'+(++n),channel:'SMS',
  direction:'inbound',body:code,to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none',...extra}).decision;
 assert.equal(text(),'claimed');
 const now=()=>campaign(db,p,c.id);
 const owners=()=>db.prepare('SELECT owner FROM ats_owner ORDER BY owner').all().map(row=>(row as {owner:string}).owner);
 return {db,c,job,text,now,owners};
}

describe('Ad to Text automation unpublished by hand',()=>{
 it('lists the live automation for the box to read',()=>{
  const {db,job}=published();
  try{
   const [live,...rest]=automations(db,p,{automations:true}).automations!;
   assert.equal(rest.length,0);
   assert.deepEqual([live.job.runId,live.bindings.workflowId],[job.runId,'workflow']);
   assert.deepEqual(automations(db,{...p,locationId:'other'},{automations:true}).automations,[]);
  }finally{db.close();}
 });

 it('stops reading Published, hands assigned contacts to a person and ignores a new coded text',()=>{
  const {db,c,job,text,now,owners}=published();
  try{
   db.prepare("INSERT INTO ats_owner VALUES(?,'second',?,'other','openclaw_inbound',?)").run(p.locationId,c.id,Date.now());
   assert.equal(automations(db,p,{unpublished:job.runId}).applied,true);
   assert.deepEqual([now().status,now().live],['Needs attention',null]);
   assert.deepEqual(owners(),['human','human']);
   assert.match(list(db,p,c.id,'csrf').run?.issue??'',/no longer published[\s\S]*Press Pause[\s\S]*page may still be up/);
   assert.notEqual(text({contactId:'new person',conversationId:'new thread'}),'claimed');
   // Pause still works from here, to switch the assistant off.
   command(db,p,{campaignId:c.id,command:'pause',revision:now().revision});
   const queued=lease(db,p,{namePolicyVersion:'2'});
   assert.deepEqual([queued.job.command,queued.job.campaignId],['pause',job.campaignId]);
   assert.notEqual(text(),'claimed');
  }finally{db.close();}
 });

 it('changes nothing for a run that is not this installation\'s live one',()=>{
  const {db,job,now,owners}=published();
  try{
   assert.equal(automations(db,p,{unpublished:'another-run'}).applied,false);
   assert.equal(automations(db,{...p,locationId:'other'},{unpublished:job.runId}).applied,false);
   assert.equal(now().status,'Published');
   assert.ok(now().live);
   assert.deepEqual(owners(),['native_ghl']);
  }finally{db.close();}
 });

 it('says the page is still up only for the code that means it',()=>{
  for(const [state,left] of [['bot_off_page_up',true],['bot_off_unfinished',false]] as const){
   const {db,c,now}=published();
   try{
    command(db,p,{campaignId:c.id,command:'pause',revision:now().revision});
    const queued=lease(db,p,{namePolicyVersion:'2'});
    progress(db,p,{runId:queued.job.runId,fence:queued.fence,eventId:'stopped',stage:'page',state:'blocked',
     final:'Needs attention',pauseState:state});
    const issue=list(db,p,c.id,'csrf').run?.issue??'';
    assert.equal(/automation is unpublished in HighLevel\. The page is still up: unpublish it by hand/.test(issue),left,issue);
   }finally{db.close();}
  }
 });
});
