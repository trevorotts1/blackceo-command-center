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

const writer={namePolicyVersion:'2'};
const HAND=/The automation is no longer published in HighLevel\. Replies from Ad to Text are stopped\. Press Pause to switch the assistant off\./;
type Published=ReturnType<typeof published>;
const act=(x:Published,cmd:string)=>command(x.db,p,{campaignId:x.c.id,command:cmd,revision:x.now().revision});
const card=(x:Published)=>list(x.db,p,x.c.id,'csrf');
const report=(x:Published)=>automations(x.db,p,{unpublished:x.job.runId});
const stamps=(x:Published)=>x.db.prepare("SELECT runId,atMs FROM ats_events WHERE eventId='automation-checked'").all();
const age=(x:Published,minutes:number)=>x.db.prepare("UPDATE ats_events SET atMs=? WHERE eventId='automation-checked'")
 .run(Date.now()-minutes*60_000);
// Edit and Build again: version two is queued while version one stays live.
function rebuild(x:Published){
 act(x,'edit');
 submit(x.db,x.now(),p,{revision:x.now().revision,capCents:0,
  approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
}
function end(x:Published,final:string){
 const leased=lease(x.db,p,writer);
 progress(x.db,p,{runId:leased.job.runId,fence:leased.fence,eventId:'ended',final});
 return leased.job.runId;
}
// Both copies of the board screens, rendered as the browser gets them.
function screens(session:object){
 require.extensions['.css']=(m:{exports:unknown})=>{m.exports={};};
 const React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
 (globalThis as {React?:unknown}).React=React; // the central copy compiles to React.createElement
 return ['../../src','../../central/src'].map(root=>{
  const {Workspace}=require(root+'/components/ad-to-text/Workspace');
  return renderToStaticMarkup(React.createElement(Workspace,{initial:session})) as string;
 });
}
const pauseButton=/>Pause (current version|campaign)<\/button>/;
const chip=(word:string)=>new RegExp('role="status">'+word+'</span>');

describe('Pause after a hand unpublish',()=>{
 it('is accepted from a Draft made by Edit, against the old live run',()=>{
  const x=published();
  try{
   act(x,'edit');
   assert.equal(report(x).applied,true);
   const draft=card(x);
   assert.deepEqual([draft.draft.status,draft.handUnpublished],['Draft',true]);
   assert.match(draft.run?.issue??'',HAND);
   for(const html of screens(draft)){assert.match(html,HAND);assert.match(html,pauseButton);}
   act(x,'pause');
   const queued=lease(x.db,p,writer).job;
   assert.deepEqual([queued.command,queued.campaignId,queued.bindings.workflowId],['pause',x.c.id,'workflow']);
  }finally{x.db.close();}
 });

 it('shows the sentence after a failed update left the old run live',()=>{
  const x=published();
  try{
   rebuild(x);
   end(x,'Needs attention');
   assert.equal(report(x).applied,true);
   assert.match(card(x).run?.issue??'',HAND);
  }finally{x.db.close();}
 });

 it('is offered when the update had ended Built',()=>{
  const x=published();
  try{
   rebuild(x);
   end(x,'Built');
   report(x);
   const built=card(x);
   assert.deepEqual([built.draft.status,built.contactsHeld],['Built',false]);
   for(const html of screens(built)){assert.match(html,HAND);assert.match(html,pauseButton);}
  }finally{x.db.close();}
 });

 it('does not fall back to the run behind any other stop note',()=>{
  const db=setup(new Database(':memory:'));
  try{
   const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
    nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
    draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
   submit(db,c,p,{revision:c.revision,capCents:0,
    approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
   const click=(cmd:string)=>command(db,p,{campaignId:c.id,command:cmd,revision:campaign(db,p,c.id).revision});
   click('pause'); // cancels the first install: no live run, note bot_unknown
   click('edit');
   assert.match(list(db,p,c.id,'csrf').run?.issue??'',/may still be on/);
   assert.equal(list(db,p,c.id,'csrf').handUnpublished,false);
   assert.throws(()=>click('pause'),/No saved installation is available/);
  }finally{db.close();}
 });

 it('cannot be named by a worker report',()=>{
  const x=published();
  try{
   act(x,'pause');
   const queued=lease(x.db,p,writer);
   progress(x.db,p,{runId:queued.job.runId,fence:queued.fence,eventId:'stopped',final:'Needs attention',
    pauseState:'hand_unpublished'});
   assert.equal(card(x).handUnpublished,false);
  }finally{x.db.close();}
 });
});

describe('How old the proof of Published is',()=>{
 it('reads Published while the proof is fresh and Not checked once it is older than 15 minutes or missing',()=>{
  const x=published();
  try{
   const state=()=>{const s=card(x);return [s.notChecked,s.campaigns[0].status,s.draft.status];};
   assert.deepEqual(state(),[false,'Published','Published']);
   for(const html of screens(card(x))){assert.match(html,chip('Published'));assert.doesNotMatch(html,/Not checked/);}
   age(x,14);
   assert.equal(card(x).notChecked,false);
   age(x,16);
   assert.deepEqual(state(),[true,'Not checked','Published']); // stored status is not changed
   const seen=Date.UTC(2026,11,29,2,29); // 9:29 PM Eastern on Dec 28
   x.db.prepare("UPDATE ats_events SET atMs=? WHERE eventId='automation-checked'").run(seen);
   assert.equal(card(x).lastChecked,seen);
   for(const html of screens(card(x))){
    assert.match(html,chip('Not checked'));
    assert.match(html,/Last seen published at Dec 28, 9:29 PM Eastern\. Ad to Text can no longer see whether the automation is still published in HighLevel\. Replies are still on\. To check, open the automation in HighLevel\. To stop, press Pause\./);
    assert.match(html,pauseButton);
   }
   x.db.prepare("DELETE FROM ats_events WHERE eventId='automation-checked'").run();
   assert.deepEqual([...state(),card(x).lastChecked],[true,'Not checked','Published',undefined]);
   for(const html of screens(card(x))){assert.match(html,chip('Not checked'));assert.doesNotMatch(html,/Last seen published at/);}
   assert.equal(automations(x.db,p,{automations:true,checked:[x.job.runId]}).ok,true);
   assert.deepEqual(state(),[false,'Published','Published']);
   assert.notEqual(x.text(),'ignore'); // replies never stopped
  }finally{x.db.close();}
 });

 it('offers Pause on a Built card whose old run is live and unchecked',()=>{
  const x=published();
  try{
   rebuild(x);
   end(x,'Built');
   x.db.prepare("DELETE FROM ats_owner").run();
   assert.doesNotMatch(screens(card(x))[0],pauseButton);
   age(x,16);
   for(const html of screens(card(x)))assert.match(html,pauseButton);
  }finally{x.db.close();}
 });

 it('ignores a check for another profile or for a run that is not live',()=>{
  const x=published();
  try{
   rebuild(x);
   const next=end(x,'Needs attention');
   age(x,16);
   const before=stamps(x);
   for(const other of [{workspaceId:'other'},{locationId:'other'},{companyId:'other'}])
    automations(x.db,{...p,...other},{automations:true,checked:[x.job.runId]});
   automations(x.db,p,{automations:true,checked:[next,'another-run']});
   assert.deepEqual(stamps(x),before);
   assert.throws(()=>automations(x.db,p,{automations:true,checked:'all'}),{status:400});
  }finally{x.db.close();}
 });

 it('hands over only contacts the assistant was answering',()=>{
  const x=published();
  try{
   x.db.prepare("INSERT INTO ats_owner VALUES(?,'gone',?,'other','suppressed',?)").run(p.locationId,x.c.id,Date.now());
   report(x);
   assert.deepEqual(x.owners(),['human','suppressed']);
  }finally{x.db.close();}
 });
});
