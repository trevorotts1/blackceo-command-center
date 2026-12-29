import './_isolated-db';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {heldNotice,reportRoutes} from '../../src/lib/ad-to-text/receiver';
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
   assert.deepEqual([draft.draft.status,draft.mayBeOn],['Draft',true]);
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
   assert.equal(list(db,p,c.id,'csrf').mayBeOn,false);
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
   assert.doesNotMatch(card(x).run?.issue??'',HAND);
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
   // Offered even while the proof is fresh: an earlier revision is still live (ad-to-text-stop-reasons).
   for(const html of screens(card(x)))assert.match(html,pauseButton);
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

const BINDINGS=(path:string,extra:Record<string,string>={})=>({funnelId:'funnel',funnelFolderId:'folder',stepId:'step',
 pageId:'page',workflowId:'workflow',agentId:'agent',workflowDigest:'workflow-digest',pageContentDigest:'page-digest',
 skill44Receipt:'receipt',fragment:'<section></section>',url:'https://'+p.domain+path,...extra});
// A route report must be newer than the last one, even within one millisecond.
const nextMs=()=>{for(const at=Date.now();Date.now()===at;);};
// The box got as far as arming the bot and publishing the automation, then the page Publish step failed.
function stopAtPublish(x:{db:Published['db']},extra:Record<string,string>={}){
 const {job,fence}=lease(x.db,p,writer);
 nextMs();
 reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
 deployment(x.db,p,{runId:job.runId,fence,operation:'deployment-prepare',mode:'mutate',key:'deployment-prepare',
  bindings:BINDINGS(job.answers.path,extra)});
 progress(x.db,p,{runId:job.runId,fence,eventId:'ended',stage:'page',state:'blocked',final:'Needs attention'});
}
// A first install that stopped there. No run was ever live, so no contact is claimed.
function firstStopped(){
 const db=setup(new Database(':memory:'));
 const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
  nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
  draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
 submit(db,c,p,{revision:c.revision,capCents:0,
  approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
 stopAtPublish({db});
 return {db,c,now:()=>campaign(db,p,c.id)} as unknown as Published;
}
function paused(x:Published){
 act(x,'pause');
 const queued=lease(x.db,p,writer).job;
 assert.ok(queued,'no box job was queued');
 assert.equal(queued.command,'pause');
 return [queued.bindings.agentId,queued.bindings.workflowId];
}

describe('Pause after a stop at the page Publish step',()=>{
 it('names the armed bot on a first install, before and after Edit',()=>{
  for(const edit of [false,true]){
   const x=firstStopped();
   try{
    if(edit){
     act(x,'edit');
     assert.deepEqual([card(x).draft.status,card(x).mayBeOn],['Draft',true]);
     for(const html of screens(card(x)))assert.match(html,pauseButton);
    }
    assert.deepEqual(paused(x),['agent','workflow']);
   }finally{x.db.close();}
  }
 });

 it('names the new bot of an update, not the old one',()=>{
  for(const edit of [false,true]){
   const x=published();
   try{
    x.db.prepare('DELETE FROM ats_owner').run(); // no contact claimed
    rebuild(x);
    stopAtPublish(x,{agentId:'new-agent',workflowId:'new-workflow'});
    if(edit)act(x,'edit');
    assert.deepEqual(paused(x),['new-agent','new-workflow']);
   }finally{x.db.close();}
  }
 });

 it('queues a box job when a contact is still claimed',()=>{
  const x=published();
  try{
   rebuild(x);
   stopAtPublish(x);
   act(x,'edit');
   assert.deepEqual(paused(x),['agent','workflow']);
   assert.deepEqual(x.owners(),['human']);
  }finally{x.db.close();}
 });

 it('still names it when Pause interrupts the next build',()=>{
  const x=firstStopped();
  try{
   act(x,'edit');
   submit(x.db,x.now(),p,{revision:x.now().revision,capCents:0,
    approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
   assert.deepEqual(paused(x),['agent','workflow']);
  }finally{x.db.close();}
 });

 it('is not offered once a later stop was read back',()=>{
  const x=published();
  try{
   act(x,'pause');
   const queued=lease(x.db,p,writer),held={runId:queued.job.runId,fence:queued.fence,
    bindings:{...queued.job.bindings,published:false}};
   deployment(x.db,p,{...held,operation:'deployment-hold',mode:'mutate',key:'hold'});
   progress(x.db,p,{...held,eventId:'held',final:'Paused'});
   act(x,'edit');
   assert.equal(card(x).mayBeOn,false);
   assert.throws(()=>act(x,'pause'),/No saved installation is available/);
  }finally{x.db.close();}
 });
});

// The private board page, rendered for real; only sign-in and configuration are stubbed.
async function boardPage(db:Published['db']){
 const Module=require('node:module'),load=Module._load;
 db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT,company_id TEXT,archived_at TEXT);'
  +'CREATE TABLE IF NOT EXISTS tasks(id,title,status,workspace_id,campaign_id,parent_task_id,source,archived_at,created_at)');
 if(!db.prepare('SELECT 1 FROM workspaces').get())
  db.prepare('INSERT INTO workspaces(id,company_id) VALUES(?,?)').run(p.workspaceId,p.companyId);
 const stubs:Record<string,unknown>={'next/headers':{headers:async()=>[]},'next/navigation':{notFound(){throw new Error('404');},useRouter:()=>({refresh(){}})},
  '@/lib/auth/tenant-context':{resolveTenantContext:async()=>({companyId:p.companyId})},
  '@/lib/ad-to-text/owner-access':{isAdToTextOwner:()=>true},
  '@/lib/ad-to-text/store':{boundOrigin(){},profile:()=>({...p,pilotOnly:true}),setup:()=>db}};
 const env={...process.env};
 Object.assign(process.env,{AD_TO_TEXT_ISOLATED_HOST:'1',AD_TO_TEXT_PILOT_ONLY:'1',AD_TO_TEXT_ENABLED:'1'});
 Module._load=(request:string,...rest:unknown[])=>stubs[request]??load.call(Module,request,...rest);
 try{
  const React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
  (globalThis as {React?:unknown}).React=React;
  // Loaded afresh, or it keeps the first caller's stubbed database.
  delete require.cache[require.resolve('../../src/app/ad-to-text/board/page')];
  const Board=require('../../src/app/ad-to-text/board/page').default;
  return (renderToStaticMarkup(await Board()) as string).replace(/<!-- -->/g,'');
 }finally{Module._load=load;process.env=env;}
}

describe('The private board and the Draft screen age Published too',()=>{
 it('reads Not checked on the board page once the proof is old',async()=>{
  const x=published();
  try{
   assert.match(await boardPage(x.db),/>Published · Revision 1</);
   age(x,31);
   const html=await boardPage(x.db);
   assert.match(html,/>Not checked · Revision 1</);
   assert.match(html,/Last seen published at .+ Eastern\. Ad to Text can no longer see/);
   assert.doesNotMatch(html,/>Published · Revision/);
  }finally{x.db.close();}
 });

 it('refreshes another campaign\'s Published in a Draft screen\'s list',async()=>{
  const {JSDOM}=require('jsdom');
  for(const root of ['../../src','../../central/src']){
   const x=published();
   const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'https://private.example/ad-to-text'});
   const before=['window','document','navigator','localStorage','sessionStorage','history','fetch','IS_REACT_ACT_ENVIRONMENT']
    .map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)] as const);
   const set=(key:string,value:unknown)=>Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
   try{
    const other=create(x.db,p,{offer:'Second offer'});
    // installationId: the central route adds it, and the central copy checks it on every read.
    const session=()=>({...list(x.db,p,other.id,'csrf'),installationId:p.installationId});
    for(const key of ['window','document','navigator','localStorage','sessionStorage','history'])set(key,key==='window'?dom.window:dom.window[key]);
    dom.window.sessionStorage.setItem('ats.installation',p.installationId);
    set('IS_REACT_ACT_ENVIRONMENT',true);
    set('fetch',async()=>new Response(JSON.stringify(session())));
    const ticks:(()=>unknown)[]=[];
    dom.window.setInterval=(tick:()=>unknown)=>ticks.push(tick);
    dom.window.clearInterval=()=>{};
    require.extensions['.css']=(m:{exports:unknown})=>{m.exports={};};
    const React=require('react'),{createRoot}=require('react-dom/client');
    set('React',React);
    const {Workspace}=require(root+'/components/ad-to-text/Workspace');
    const app=createRoot(dom.window.document.getElementById('root'));
    await React.act(async()=>{app.render(React.createElement(Workspace,{initial:session()}));});
    const options=()=>[...dom.window.document.querySelectorAll('option')].map((o:any)=>o.textContent);
    assert.ok(options().includes('Consultation · Published'),options().join('|'));
    age(x,16);
    await React.act(async()=>{for(const tick of ticks)await tick();});
    assert.ok(options().includes('Consultation · Not checked'),root+' '+options().join('|'));
    // The open draft moved on elsewhere and the box checked again: the list still follows.
    x.db.prepare('UPDATE ats_campaign SET revision=revision+1 WHERE id=?').run(other.id);
    age(x,0);
    await React.act(async()=>{for(const tick of ticks)await tick();});
    assert.ok(options().includes('Consultation · Published'),root+' '+options().join('|'));
    await React.act(async()=>{app.unmount();});
   }finally{
    for(const [key,descriptor] of before)
     if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete (globalThis as any)[key];
    dom.window.close();x.db.close();
   }
  }
 });
});

// An update that publishes, with the bot the box built for it.
function publishUpdate(x:Published,agentId:string){
 const {job,fence}=lease(x.db,p,writer);
 nextMs();
 reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
 const bindings=BINDINGS(job.answers.path,{agentId});
 for(const operation of ['deployment-prepare','deployment-open'])
  deployment(x.db,p,{runId:job.runId,fence,operation,mode:'mutate',key:operation,bindings});
 progress(x.db,p,{runId:job.runId,fence,eventId:'publish',bindings:{...bindings,published:true},
  kit:['A','B','C','D'].map(variant=>({variant})),final:'Published'});
 return job.revision as number;
}
// Pause as the box sees it: every bot it is asked to switch off.
function asked(x:Published,by=p){
 command(x.db,by,{campaignId:x.c.id,command:'pause',revision:x.now().revision});
 const leased=lease(x.db,by,writer);
 assert.ok(leased.job,'no box job was queued');
 assert.equal(leased.job.command,'pause');
 return {...leased,bots:[...(leased.job.bots??[])].sort()};
}
function answer(x:Published,leased:{job:any;fence:any},report:Record<string,unknown>,by=p){
 const refs={runId:leased.job.runId,fence:leased.fence};
 if(report.final==='Paused'){
  const held={...refs,bindings:{...leased.job.bindings,published:false}};
  deployment(x.db,by,{...held,operation:'deployment-hold',mode:'mutate',key:'hold'});
  progress(x.db,by,{...held,eventId:'stopped',...report});
 }else progress(x.db,by,{...refs,eventId:'stopped',stage:'agent',state:'blocked',...report});
}
const issueOf=(x:Published,by=p)=>list(x.db,by,x.c.id,'csrf').run?.issue??'';
const SAYS_OFF=/assistant is off/;
const UNSHOWN=(...revisions:number[])=>new RegExp('Could not be shown off: '
 +revisions.map(r=>'the assistant built for Revision '+r).join(', ')+'\\.');

describe('Pause switches off every bot the campaign armed',()=>{
 it('asks for the old and the new bot after a published update, and says off only when both read off',()=>{
  const x=published();
  try{
   rebuild(x);
   publishUpdate(x,'new-agent');
   const first=asked(x);
   assert.deepEqual(first.bots,['agent','new-agent']);
   // A box that only switched off the bot in its bindings must not be read as "off".
   answer(x,first,{final:'Paused',pauseState:'off'});
   assert.match(issueOf(x),UNSHOWN(x.job.revision));
   assert.doesNotMatch(issueOf(x),SAYS_OFF);
   assert.equal(card(x).mayBeOn,true);
   for(const html of screens(card(x)))assert.match(html,pauseButton);
   const second=asked(x);
   assert.ok(second.bots.includes('agent'));
   answer(x,second,{final:'Paused',pauseState:'off',botsOff:second.bots});
   assert.equal(issueOf(x),'');
   assert.equal(card(x).mayBeOn,false);
  }finally{x.db.close();}
 });

 it('names each bot the box could not show off',()=>{
  for(const state of ['bot_off_page_up','bot_off_published','not_stopped']){
   const x=published();
   try{
    rebuild(x);
    const update=publishUpdate(x,'new-agent');
    const leased=asked(x);
    answer(x,leased,{final:'Needs attention',pauseState:state,botsOff:['agent']});
    assert.match(issueOf(x),UNSHOWN(update),state);
    assert.doesNotMatch(issueOf(x),SAYS_OFF,state);
    answer(x,asked(x),{final:'Needs attention',pauseState:'bot_off_page_up',botsOff:['agent','new-agent']});
    assert.match(issueOf(x),/assistant is off[\s\S]*page is still up/,state);
   }finally{x.db.close();}
  }
 });

 it('asks for both bots when an update stopped at Publish, before and after Edit, and while it builds',()=>{
  for(const step of ['stopped','edited','building']){
   const x=published(); // the old bot holds the contact
   try{
    rebuild(x);
    if(step==='building'){
     const {job,fence}=lease(x.db,p,writer);
     nextMs();
     reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
      {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
     deployment(x.db,p,{runId:job.runId,fence,operation:'deployment-prepare',mode:'mutate',key:'deployment-prepare',
      bindings:BINDINGS(job.answers.path,{agentId:'new-agent'})});
     command(x.db,p,{campaignId:x.c.id,command:'pause',revision:x.now().revision});
     x.db.prepare('UPDATE ats_run SET untilMs=0').run();
     assert.deepEqual([...lease(x.db,p,writer).job.bots].sort(),['agent','new-agent'],step);
     continue;
    }
    stopAtPublish(x,{agentId:'new-agent'});
    if(step==='edited')act(x,'edit');
    assert.deepEqual(asked(x).bots,['agent','new-agent'],step);
   }finally{x.db.close();}
  }
 });

 it('asks for every bot after several failed updates',()=>{
  const x=published();
  try{
   for(const agentId of ['second','third']){
    rebuild(x);
    stopAtPublish(x,{agentId});
   }
   assert.deepEqual(asked(x).bots,['agent','second','third']);
  }finally{x.db.close();}
 });
});

describe('Pause stays reachable while a bot is on',()=>{
 it('is offered on Archived after Edit then Archive with nothing live',()=>{
  const x=firstStopped();
  try{
   act(x,'edit');
   act(x,'archive');
   assert.deepEqual([card(x).draft.status,card(x).mayBeOn],['Archived',true]);
   for(const html of screens(card(x)))assert.match(html,pauseButton);
   const leased=asked(x);
   assert.deepEqual(leased.bots,['agent']);
   answer(x,leased,{final:'Paused',pauseState:'off',botsOff:['agent']});
   assert.equal(card(x).mayBeOn,false);
  }finally{x.db.close();}
 });

 it('is offered on Archived and on Paused after a live campaign was archived, which leaves the bot on',()=>{
  const x=published();
  try{
   act(x,'archive');
   const queued=lease(x.db,p,writer),held={runId:queued.job.runId,fence:queued.fence,
    bindings:{...queued.job.bindings,published:false}};
   for(const operation of ['deployment-hold','deployment-archive'])
    deployment(x.db,p,{...held,operation,mode:'mutate',key:operation});
   progress(x.db,p,{...held,eventId:'archived',final:'Archived'});
   assert.deepEqual([card(x).draft.status,card(x).mayBeOn],['Archived',true]);
   for(const html of screens(card(x)))assert.match(html,pauseButton);
   x.db.prepare("UPDATE ats_campaign SET status='Paused'").run(); // as a restore leaves it
   for(const html of screens(card(x)))assert.match(html,pauseButton);
   assert.deepEqual(asked(x).bots,['agent']);
  }finally{x.db.close();}
 });

 it('switches the bot off on the first Pause under a refreshed grant on an edited, serving campaign',()=>{
  const x=published(),changed={...p,permissionRevision:'second'};
  try{
   act(x,'edit');
   command(x.db,changed,{campaignId:x.c.id,command:'pause',revision:x.now().revision});
   assert.match(issueOf(x,changed),/may still be on/);
   assert.deepEqual(lease(x.db,changed,writer).job?.bots,['agent']);
  }finally{x.db.close();}
 });

 it('is not refused after Edit because the permission grant was refreshed',()=>{
  const changed={...p,permissionRevision:'second'};
  for(const archive of [false,true]){
   const x=firstStopped();
   try{
    act(x,'edit');
    if(archive)act(x,'archive');
    const leased=asked(x,changed);
    assert.deepEqual([leased.job.permissionRevision,leased.bots],['second',['agent']]);
    // A failed attempt can be tried again under the same refreshed grant.
    answer(x,leased,{final:'Needs attention',pauseState:'not_stopped',botsOff:[]},changed);
    assert.match(issueOf(x,changed),/still on in HighLevel/);
    const again=asked(x,changed);
    assert.deepEqual(again.bots,['agent']);
    answer(x,again,{final:'Paused',pauseState:'off',botsOff:['agent']},changed);
    assert.equal(card(x).mayBeOn,false);
   }finally{x.db.close();}
  }
 });
});

// The box leases the queued build and gets the receipt it waits for before it switches the bot on.
function prepareBuild(x:Published,agentId:string){
 const {job,fence}=lease(x.db,p,writer);
 nextMs();
 reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
 deployment(x.db,p,{runId:job.runId,fence,operation:'deployment-prepare',mode:'mutate',key:'deployment-prepare',
  bindings:BINDINGS(job.answers.path,{agentId})});
 return {job,fence};
}

describe('No earlier notice says off once the box switches HighLevel on again',()=>{
 it('after Pause read off, Edit and a new build: while it runs, after it stops, and after Edit again',()=>{
  for(const [first,agentId] of [['published','agent'],['published','new-agent'],['stopped','agent'],['stopped','new-agent']]){
   const x=first==='published'?published():firstStopped(),label=first+' '+agentId;
   const onNotOff=()=>{
    assert.doesNotMatch(issueOf(x),SAYS_OFF,label);
    assert.match(issueOf(x),/may still be on/,label);
   };
   try{
    const leased=asked(x);
    answer(x,leased,{final:'Needs attention',pauseState:'bot_off_page_up',botsOff:['agent']});
    assert.match(issueOf(x),SAYS_OFF,label);
    rebuild(x);
    const {job,fence}=prepareBuild(x,agentId);
    onNotOff();
    progress(x.db,p,{runId:job.runId,fence,eventId:'ended',stage:'page',state:'blocked',final:'Needs attention'});
    onNotOff();
    act(x,'edit');
    onNotOff();
   }finally{x.db.close();}
  }
 });

 it('after Resume gets its receipt',()=>{
  const x=published();
  try{
   answer(x,asked(x),{final:'Paused',pauseState:'bot_off_published',botsOff:['agent']});
   assert.match(issueOf(x),SAYS_OFF);
   act(x,'resume');
   const {job,fence}=lease(x.db,p,writer);
   nextMs();
   reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
    {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
   deployment(x.db,p,{runId:job.runId,fence,operation:'deployment-resume-ready',mode:'mutate',key:'resume-ready',
    bindings:job.bindings});
   assert.doesNotMatch(issueOf(x),SAYS_OFF);
   assert.match(issueOf(x),/may still be on/);
  }finally{x.db.close();}
 });
});

// Pause, then whatever box job that one click queued under the refreshed grant.
function press(x:Published,by:typeof p){
 command(x.db,by,{campaignId:x.c.id,command:'pause',revision:x.now().revision});
 x.db.prepare('UPDATE ats_run SET untilMs=0').run(); // the old worker's lease has run out
 const job=lease(x.db,by,writer).job;
 return job&&[job.command,job.permissionRevision,[...job.bots??[]].sort()];
}

describe('A refreshed permission grant does not keep Pause from a bot that is on',()=>{
 const changed={...p,permissionRevision:'second'};
 const contactless=(x:Published)=>x.db.prepare('DELETE FROM ats_owner').run();

 it('queues the box job on the first press while a new build runs, before and after it armed its bot',()=>{
  for(const held of [true,false])for(const armed of [false,true]){
   const x=published();
   try{
    if(!held)contactless(x);
    rebuild(x);
    if(armed)prepareBuild(x,'new-agent');else lease(x.db,p,writer);
    assert.deepEqual(press(x,changed),['pause','second',armed?['agent','new-agent']:['agent']],'held '+held+' armed '+armed);
   }finally{x.db.close();}
  }
 });

 it('queues it on the first press for a first build, running or stopped at Publish',()=>{
  for(const step of ['building','stopped']){
   const x=firstStopped();
   try{
    if(step==='building'){
     act(x,'retry');
     lease(x.db,p,writer);
    }
    assert.deepEqual(press(x,changed),['pause','second',['agent']],step);
   }finally{x.db.close();}
  }
 });

 it('is not refused after an update stopped at Publish with no Edit',()=>{
  for(const held of [true,false]){
   const x=published();
   try{
    if(!held)contactless(x);
    rebuild(x);
    stopAtPublish(x,{agentId:'new-agent'});
    assert.deepEqual(press(x,changed),['pause','second',['agent','new-agent']],'held '+held);
   }finally{x.db.close();}
  }
 });

 it('is not refused after a hand unpublish',()=>{
  const x=published();
  try{
   report(x);
   assert.deepEqual(press(x,changed),['pause','second',['agent']]);
  }finally{x.db.close();}
 });

 it('queues the box job on the first press of a published campaign',()=>{
  const x=published();
  try{
   assert.deepEqual(press(x,changed),['pause','second',['agent']]);
  }finally{x.db.close();}
 });

 it('queues the box job on the first press that interrupts a Resume after it armed the bot',()=>{
  const x=published();
  try{
   answer(x,asked(x),{final:'Paused',pauseState:'bot_off_published',botsOff:['agent']});
   act(x,'resume');
   const {job,fence}=lease(x.db,p,writer);
   nextMs();
   reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
    {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
   deployment(x.db,p,{runId:job.runId,fence,operation:'deployment-resume-ready',mode:'mutate',key:'resume-ready',
    bindings:job.bindings});
   assert.deepEqual(press(x,changed),['pause','second',['agent']]);
  }finally{x.db.close();}
 });
});

it('warns on the Archived screen when Edit then Archive left a bot on',()=>{
 const x=firstStopped();
 try{
  act(x,'edit');
  act(x,'archive');
  assert.equal(card(x).draft.status,'Archived');
  assert.match(issueOf(x),/may still be on/);
  for(const html of screens(card(x)))assert.match(html,/may still be on/);
 }finally{x.db.close();}
});

describe('A held contact is shown whatever state the campaign is in',()=>{
 // The box's report with nothing live: no route, so no per-campaign issue either.
 const tell=(x:Published,ids:string[],extra:Record<string,unknown>={})=>{
  nextMs();
  // Twice: the board page's installation is a pilot, a separate report subject from p.
  for(const pilot of [false,true])reportRoutes(x.db,{...p,pilotOnly:pilot},{pilot,contactDigest:digest('[]'),
   observed:Date.now(),routes:[],inboundIssues:[],held:ids.map(campaignId=>({campaignId,observed:1})),...extra});
 };
 const times=(html:string)=>html.split('text is on hold').length-1;
 const named=(x:Published)=>'Campaign: “Consultation” (Priority Code '+x.job.prefix+'). Your assistant is paused for that person';

 it('shows it once on the board page and both screens, and drops it when the box does',async()=>{
  const x=published();
  try{
   tell(x,[x.c.id]);
   for(const status of ['Published','Paused','Needs attention','Built','Archived','Draft']){
    x.db.prepare('UPDATE ats_campaign SET status=?,live=CASE WHEN ?=\'Published\' THEN live END').run(status,status);
    for(const html of [await boardPage(x.db),...screens({...card(x),installationId:p.installationId})]){
     assert.equal(times(html),1,status);
     assert.ok(html.includes(named(x)),status);
    }
   }
   tell(x,[]);
   assert.equal(card(x).heldNotice,undefined);
   assert.equal(times(await boardPage(x.db)),0);
  }finally{x.db.close();}
 });

 it('is not shown a second time by the live campaign\'s own issue line',()=>{
  const x=published();
  try{
   nextMs();
   const {prefix,number,revision}=x.job;
   reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),
    routes:[{campaignId:x.c.id,prefix,number,revision,expires:Date.now()+90000}],
    inboundIssues:[{campaignId:x.c.id,revision,reason:'stop-unclear',observed:1}],held:[{campaignId:x.c.id,observed:1}]});
   assert.equal(card(x).inboundIssue?.reason,'stop-unclear');
   for(const html of screens({...card(x),installationId:p.installationId}))assert.equal(times(html),1);
  }finally{x.db.close();}
 });

 it('stays inside one company, workspace and location, and refuses a malformed report',()=>{
  const x=published();
  try{
   const theirs=create(x.db,{...p,companyId:'other'},{offer:'Their offer'});
   tell(x,[theirs.id,'']);
   assert.match(card(x).heldNotice??'',/^A customer’s text is on hold\. No campaign is live on that line\. Your assistant/);
   tell(x,[x.c.id]);
   for(const other of [{companyId:'other'},{workspaceId:'other'},{locationId:'other'}])
    assert.equal(heldNotice(x.db,{...p,...other}),undefined);
   for(const held of [{},[{campaignId:x.c.id,observed:1,text:'x'}],[{campaignId:x.c.id}],
     [{campaignId:x.c.id,observed:1},{campaignId:x.c.id,observed:1}]])
    assert.throws(()=>tell(x,[],{held}),{status:409});
   assert.match(card(x).heldNotice??'',/Consultation/);
  }finally{x.db.close();}
 });
});
