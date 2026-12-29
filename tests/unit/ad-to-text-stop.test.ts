import './_isolated-db';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Database from 'better-sqlite3';
import {reportRoutes} from '../../src/lib/ad-to-text/receiver';
import {campaign,create,setup,digest,type Profile} from '../../src/lib/ad-to-text/store';
import {command,lease,list,progress,submit} from '../../src/lib/ad-to-text/jobs';
import {transfer} from '../../src/lib/ad-to-text/transfer';
import {incoming,register} from '../../src/lib/ad-to-text/events';
import {deployment} from '../../src/lib/ad-to-text/deployment';
import {HANDOFF_REQUEST,consumeHandoff} from '../../src/lib/ad-to-text/responder-handoff';
import {migrations} from '../../src/lib/db/migrations';

const p:Profile={conversationResponder:'native_ghl',enabled:true,permissionRevision:'first',pilotOnly:false,tenantId:'sample-tenant',
 commandOrigin:'https://private.example',companyId:'example',ownerSubject:'owner',ownerChatId:'private',workspaceId:'sales',
 locationId:'demo',installationId:'local',domain:'page.example',lines:['+12025550123'],calendars:[],
 companyName:'Example',locationName:'Demo',guideBase:'',publicBase:'https://visits.example/api/ad-to-text'};
const MAY=/may still be on[\s\S]*may still get replies[\s\S]*Press Pause again\. /,NOT_TOLD=/HighLevel has not been told yet[\s\S]*Press Pause again\. /;
const writer={namePolicyVersion:'2'};

// A leased install that has opened enrollment at the provider but not reported Published yet.
function installing(profile:Profile=p,prepared=true){
 const db=setup(new Database(':memory:')),external=profile.conversationResponder==='openclaw';
 const c=create(db,profile,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
  nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
  draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
 submit(db,c,profile,{revision:c.revision,capCents:0,
  approvals:{plan:true,nativeTranslation:!external,crmWrites:true,publish:true,paidGeneration:false}});
 const {job,fence}=lease(db,profile,writer);
 reportRoutes(db,profile,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
 const bindings={funnelId:'funnel',funnelFolderId:'folder',stepId:'step',pageId:'page',workflowId:'workflow',
  workflowDigest:'workflow-digest',pageContentDigest:'page-digest',skill44Receipt:'receipt',fragment:'<section></section>',url:'https://'+profile.domain+job.answers.path,
  ...(external?{conversationResponder:'openclaw',responderDigest:job.responderDigest,workflowApi:'managed',workflowDriver:'skill44-draft'}
   :{agentId:'agent'})};
 if(external){
  // The already-approved operator record a managed workflow needs.
  migrations.find(m=>m.id==='177')!.up(db);
  const hash=digest('intent'),event=db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)');
  event.run(job.runId,'workflow-request',JSON.stringify({id:'request',hash}),Date.now());
  db.prepare(`INSERT INTO launch_approvals(approval_id,tenant_id,client_identity_ref,kind,plan_hash,scope,expires_at,source_message_ref,created_at)
   VALUES('fixture',?,?,'automation_write',?,'{}',?,'approval-request:request',?)`).run(profile.tenantId,profile.ownerSubject,'sha256:'+hash,
   new Date(Date.now()+60000).toISOString(),new Date().toISOString());
  event.run(job.runId,'external-approved',JSON.stringify({hash,responderDigest:job.responderDigest,approvalId:'fixture'}),Date.now());
 }
 const refs={runId:job.runId,fence};
 const open=()=>deployment(db,profile,{...refs,operation:'deployment-open',mode:'mutate',key:'deployment-open',bindings});
 const prepare=()=>deployment(db,profile,{...refs,operation:'deployment-prepare',mode:'mutate',key:'deployment-prepare',bindings});
 if(prepared)prepare();
 const finish=(eventId='publish')=>progress(db,profile,{...refs,eventId,bindings:{...bindings,published:true},
  kit:['A','B','C','D'].map(variant=>({variant})),final:'Published'});
 const now=()=>campaign(db,profile,c.id);
 const pause=(by:Profile=profile,seen=now().revision)=>command(db,by,{campaignId:c.id,command:'pause',revision:seen});
 const act=(name:string)=>command(db,profile,{campaignId:c.id,command:name,revision:now().revision});
 const card=(by:Profile=profile)=>list(db,by,c.id,'csrf');
 const owners=()=>db.prepare('SELECT DISTINCT owner FROM ats_owner').all();
 return {db,c,job,bindings,prepare,open,finish,now,pause,act,card,owners};
}

// Published, with one contact already assigned to the bot.
function published(){
 const x=installing();
 x.open();x.finish();
 const code=x.job.prefix+'-A-6QX9T4K2MP';
 register(x.db,p,{visitScope:x.job.visitScope,origin:'https://'+p.domain,code});
 let n=0;
 const text=()=>incoming(x.db,p,{campaignId:x.c.id,revision:x.job.revision,locationId:p.locationId,contactId:'person',
  conversationId:'thread',provider:'ghl',pilot:false,atMs:Date.now(),messageId:'message-'+(++n),channel:'SMS',direction:'inbound',
  body:code,to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none'}).decision;
 assert.equal(text(),'claimed');
 const stopped=()=>{
  assert.equal(x.now().live,null);
  assert.deepEqual(x.owners(),[{owner:'human'}]);
  assert.notEqual(text(),'claimed');
 };
 // The queued HighLevel hold, run by a worker that sends no bot state.
 const hold=(extra:Record<string,unknown>={},by:Profile=p)=>{
  const leased=lease(x.db,by,writer),refs={runId:leased.job.runId,fence:leased.fence,bindings:{...leased.job.bindings,published:false}};
  deployment(x.db,by,{...refs,operation:'deployment-hold',mode:'mutate',key:'hold'});
  progress(x.db,by,{...refs,eventId:'held',final:'Paused',...extra});
 };
 return {...x,text,stopped,hold};
}

describe('Ad to Text owner stop',()=>{
 it('stops on one click from a page that is out of date, and a second click changes nothing',()=>{
  const {db,pause,stopped,card,now}=published();
  try{
   const seen=now().revision-1;
   pause(p,seen);
   stopped();
   const after=now();
   pause(p,seen);
   assert.deepEqual(now(),after);
   assert.match(card().run?.issue||'',MAY);
  }finally{db.close();}
 });
 for(const [name,change] of Object.entries({
  grant:{permissionRevision:'second'},line:{lines:['+12025550199']},domain:{domain:'other.example'},
  'pilot list':{pilotOnly:true,pilotContactIds:['person']},
 })){
  it('stops when the '+name+' changed since approval, and nothing restarts it',()=>{
   const x=published(),changed={...p,...change};
   try{
    x.pause(changed);
    x.stopped();
    // A refreshed grant alone: the first press asks the box to switch the bot off.
    assert.equal(x.card(changed).draft.status,name==='grant'?'Building':'Needs attention');
    assert.match(x.card(changed).run?.issue||'',MAY);
    if(name!=='grant')assert.throws(()=>x.pause(changed),{status:409});
    assert.equal(x.now().live,null);
    assert.equal(lease(x.db,name==='grant'?changed:p,writer).job?.command,name==='grant'?'pause':undefined);
    assert.throws(()=>x.act('retry'),name==='grant'?{status:409}:/This work was paused/);
    assert.throws(()=>x.act('resume'),{status:409});
   }finally{x.db.close();}
  });
 }
 for(const state of ['open','reconcile']){
  it('stops while an installation transfer is '+state+', and finishing it cannot reopen the campaign',()=>{
   const x=published(),{db,c,job}=x;
   try{
    const request={revision:x.now().revision};
    const {transferId}=transfer(db,p,x.now(),'transfer',request) as {transferId:string};
    const resources={funnelFolderId:'folder',mediaFolderId:'media',workflowFolderId:'flows',funnelId:'funnel',
     stepId:'step',pageId:'page',agentId:'agent',workflowId:'workflow',url:'https://'+p.domain+job.answers.path};
    const receipt={schema:'ad-to-text.return.v1',mode:'transfer',transferId,importId:'return',companyId:p.companyId,
     locationId:p.locationId,workspaceId:p.workspaceId,runId:job.runId,campaignId:c.id,revision:request.revision,
     planDigest:job.planDigest,operations:[],outcomes:[],unresolved:[],evidenceRefs:[],resourceBindings:resources};
    const send=()=>transfer(db,p,x.now(),'import',{...request,receipt});
    if(state==='reconcile')send();
    x.pause();
    x.stopped();
    x.pause();
    assert.match(x.card().run?.issue||'',NOT_TOLD);
    if(state==='open')send();
    const identity={...request,transferId,planDigest:job.planDigest,locationId:p.locationId};
    transfer(db,p,x.now(),'reconcile',{...identity,externalStopped:true,pending:0,matches:true,observed:resources,
     evidence:{folder:'f',owner:'o',definitions:'d',publication:'p',appointment:'a',outcomes:'out',intents:'i'}});
    transfer(db,p,x.now(),'accept',identity);
    assert.throws(()=>x.act('retry'),/This work was paused/);
    assert.equal(lease(db,p,writer).job,null);
    assert.equal(x.now().live,null);
   }finally{db.close();}
  });
 }
 for(const final of ['Needs attention','Built']){
  it('releases a contact still assigned after an update ended '+final+' without publishing',()=>{
   const x=published(),changed={...p,permissionRevision:'second'};
   try{
    x.act('edit');
    submit(x.db,x.now(),p,{revision:x.now().revision,capCents:0,
     approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
    const leased=lease(x.db,p,writer),refs={runId:leased.job.runId,fence:leased.fence};
    reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
     {campaignId:x.c.id,prefix:leased.job.prefix,number:leased.job.number,revision:leased.job.revision,expires:Date.now()+90000}]});
    deployment(x.db,p,{...refs,operation:'deployment-prepare',mode:'mutate',key:'deployment-prepare',bindings:x.bindings});
    progress(x.db,p,{...refs,eventId:'ended',final});
    assert.equal(x.now().live,null);
    assert.deepEqual(x.owners(),[{owner:'native_ghl'}]);
    x.pause(changed);
    x.stopped();
    assert.equal(lease(x.db,changed,writer).job?.command,'pause');
    assert.match(x.card(changed).run?.issue||'',MAY);
   }finally{x.db.close();}
  });
 }
 for(const final of ['Needs attention','Built']){
  for(const [grant,change] of Object.entries({same:{},changed:{permissionRevision:'second'}})){
   it('pauses after an update ended '+final+' and then Edit, on the '+grant+' grant',()=>{
    const x=published(),by={...p,...change};
    try{
     x.act('edit');
     submit(x.db,x.now(),p,{revision:x.now().revision,capCents:0,
      approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
     const leased=lease(x.db,p,writer),refs={runId:leased.job.runId,fence:leased.fence};
     reportRoutes(x.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
      {campaignId:x.c.id,prefix:leased.job.prefix,number:leased.job.number,revision:leased.job.revision,expires:Date.now()+90000}]});
     deployment(x.db,p,{...refs,operation:'deployment-prepare',mode:'mutate',key:'deployment-prepare',bindings:x.bindings});
     progress(x.db,p,{...refs,eventId:'ended',final});
     assert.equal(x.now().live,null);
     // The update's card still has a contact on the bot, so it must offer Pause.
     assert.equal(x.card(by).contactsHeld,true);
     x.act('edit');
     assert.equal(x.card(by).contactsHeld,true);
     x.pause(by);
     x.stopped();
     assert.equal(x.card(by).contactsHeld,false);
     // The box is asked to switch off what the update armed, under a renewed grant too.
     const queued=lease(x.db,by,writer).job;
     assert.deepEqual([queued.command,queued.bindings.agentId,queued.bindings.workflowId],['pause','agent','workflow']);
     assert.match(x.card(by).run?.issue||'',MAY);
    }finally{x.db.close();}
   });
  }
 }
 it('offers Pause and shows the stop notice on both screens',()=>{
  for(const dir of ['src','central/src']){
   const screen=(name:string)=>readFileSync(dir+'/components/ad-to-text/'+name+'.tsx','utf8');
   assert.ok(screen('Workspace').includes('(session.liveRevision || session.contactsHeld || session.mayBeOn) && <button'),dir);
   assert.ok(screen('Workspace').includes('{draftMode && session.run?.issue && <p'),dir);
   assert.ok(screen('Campaign').includes("session.contactsHeld ? ['pause' as const] : []"),dir);
  }
 });
 it('stops an edited draft that is still serving when the account needs review',()=>{
  const x=published(),changed={...p,permissionRevision:'second'};
  try{
   x.act('edit');
   x.pause(changed);
   x.stopped();
   assert.equal(lease(x.db,changed,writer).job?.command,'pause');
   assert.match(x.card(changed).run?.issue||'',MAY);
  }finally{x.db.close();}
 });
 it('keeps the stop and says HighLevel was not told when its pause cannot be queued',()=>{
  const boom="CREATE TRIGGER boom BEFORE INSERT ON ats_run BEGIN SELECT RAISE(ABORT,'boom'); END";
  const x=published();
  try{
   x.db.exec(boom);
   x.pause();
   x.stopped();
   assert.match(x.card().run?.issue||'',NOT_TOLD);
   assert.doesNotMatch(x.card().run?.issue||'',/boom/);
  }finally{x.db.close();}
  const y=installing();
  try{
   y.db.exec(boom);
   y.pause();
   assert.throws(y.open,{status:409});
   assert.throws(()=>y.finish(),{status:409});
   assert.match(y.card().run?.issue||'',NOT_TOLD);
  }finally{y.db.close();}
 });
 it('changes nothing when the stop itself fails part way',()=>{
  const x=published();
  try{
   const all=()=>['ats_campaign','ats_run','ats_owner','ats_events'].map(t=>x.db.prepare('SELECT * FROM '+t).all());
   const before=all();
   x.db.exec("CREATE TRIGGER boom BEFORE INSERT ON ats_events BEGIN SELECT RAISE(ABORT,'boom'); END");
   // Called without the route's transaction on purpose.
   assert.throws(()=>x.pause({...p,permissionRevision:'second'}),/boom/);
   assert.deepEqual(all(),before);
  }finally{x.db.close();}
 });
 it('stops while a worker lease is still live',()=>{
  const x=published();
  try{
   x.db.prepare('UPDATE ats_run SET untilMs=?').run(Date.now()+100000);
   x.pause();
   x.stopped();
   assert.equal(lease(x.db,p,writer).job,null);
  }finally{x.db.close();}
 });
 for(const prepared of [true,false]){
  it('refuses a running installer and a retry already on the way ('+(prepared?'prepared':'nothing prepared yet')+')',()=>{
   const x=installing(p,prepared);
   try{
    const seen=x.now().revision;
    x.pause();
    assert.throws(x.prepare,{status:409});
    assert.throws(x.open,{status:409});
    assert.throws(()=>x.finish(),{status:409});
    x.db.prepare('UPDATE ats_run SET untilMs=0').run();
    assert.throws(()=>command(x.db,p,{campaignId:x.c.id,command:'retry',revision:seen}),{status:409});
    assert.throws(()=>x.act('retry'),{status:409});
    // The only work left for a worker is the HighLevel hold, when there is something to hold.
    assert.equal(lease(x.db,p,writer).job?.command,prepared?'pause':undefined);
    assert.equal(x.now().live,null);
   }finally{x.db.close();}
  });
 }
 it('keeps the account checks in front of the stop',()=>{
  const x=published();
  try{
   for(const other of [{locationId:'other'},{companyId:'other'},{workspaceId:'other'}])
    assert.throws(()=>x.pause({...p,...other},x.now().revision),{status:404});
   assert.throws(()=>x.pause({...p,enabled:false}),{status:409});
   assert.equal(x.now().live,x.job.runId);
   assert.deepEqual(x.owners(),[{owner:'native_ghl'}]);
  }finally{x.db.close();}
 });
 it('cancels a reply that was being handed over',()=>{
  const external:Profile={...p,conversationResponder:'openclaw',openclawAgentId:'signed-worker'};
  const before=process.env.AD_TO_TEXT_RELEASE;
  process.env.AD_TO_TEXT_RELEASE='test-release';
  const x=installing(external);
  try{
   x.open();x.finish();
   const code=x.job.prefix+'-A-6QX9T4K2MP',second=x.job.prefix+'-A-6QX9T4K2MR';
   const reserve=(contactId:string,word:string)=>{
    register(x.db,external,{visitScope:x.job.visitScope,origin:'https://'+p.domain,code:word});
    const event={contactId,conversationId:'thread-'+contactId,messageId:'message-'+contactId,body:word,
     from:'+12025550101',to:p.lines[0]};
    const issued=x.db.transaction(()=>incoming(x.db,external,{...event,campaignId:x.c.id,revision:x.job.revision,
     locationId:p.locationId,provider:'ghl',pilot:false,atMs:Date.now(),channel:'SMS',direction:'inbound',
     replyPermitted:true,suppressed:false,optOut:false,owner:'none'},Date.now()+60000))() as {decision:string;claimId:string};
    assert.equal(issued.decision,'handoff');
    const send=(operation:string)=>x.db.transaction(()=>consumeHandoff(x.db,external,{schema:HANDOFF_REQUEST,operation,
     claimId:issued.claimId,conversationResponder:'openclaw',locationId:p.locationId,campaignId:x.c.id,revision:x.job.revision,
     contactId,conversationId:event.conversationId,messageId:event.messageId,receivingNumber:event.to,phone:event.from,
     messageBody:event.body}))();
    return send;
   };
   const taken=reserve('person',code),waiting=reserve('neighbor',second);
   taken('handoff');taken('handoff-check');
   x.pause(external,x.now().revision-1);
   assert.throws(()=>taken('handoff-check'),{status:409});
   assert.throws(()=>waiting('handoff'),{status:409});
   assert.equal((x.db.prepare('SELECT count(*) n FROM ats_responder_claim WHERE consumed IS NOT NULL').get() as {n:number}).n,1);
  }finally{
   x.db.close();
   if(before===undefined)delete process.env.AD_TO_TEXT_RELEASE;else process.env.AD_TO_TEXT_RELEASE=before;
  }
 });
 it('keeps the notice through an old worker\'s "Paused", time and an edit, until a new publish',t=>{
  const x=published();
  try{
   x.pause();
   x.hold();
   assert.equal(x.card().run?.status,'Paused');
   assert.match(x.card().run?.issue||'',MAY);
   const later=Date.now()+30*86400000;
   const clock=t.mock.method(Date,'now',()=>later);
   assert.match(x.card().run?.issue||'',MAY);
   clock.mock.restore();
   x.act('edit');
   assert.match(x.card().run?.issue||'',MAY);
  }finally{x.db.close();}
  const y=published();
  try{
   y.pause();
   y.hold();
   y.act('resume');
   assert.match(y.card().run?.issue||'',MAY);
   const leased=lease(y.db,p,writer),refs={runId:leased.job.runId,fence:leased.fence},bindings={...leased.job.bindings};
   reportRoutes(y.db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
    {campaignId:y.c.id,prefix:leased.job.prefix,number:leased.job.number,revision:leased.job.revision,expires:Date.now()+90000}]});
   for(const operation of ['deployment-resume-ready','deployment-open'])
    deployment(y.db,p,{...refs,bindings,operation,mode:'mutate',key:operation});
   progress(y.db,p,{...refs,eventId:'resumed',bindings:{...bindings,published:true},final:'Published'});
   assert.equal(y.card().run?.issue,null);
  }finally{y.db.close();}
 });
 it('changes the notice only on the state a stopping worker read back',()=>{
  for(const confirmed of ['off','bot_off_unfinished']){
   const x=published();
   try{
    x.pause();
    const leased=lease(x.db,p,writer);
    let n=0;
    const says=(pauseState?:unknown)=>{
     progress(x.db,p,{runId:leased.job.runId,fence:leased.fence,eventId:'state-'+(++n),...(pauseState===undefined?{}:{pauseState})});
     return x.card().run?.issue||'';
    };
    assert.match(says('not_stopped'),/assistant is still on in HighLevel/);
    assert.match(says(),/assistant is still on in HighLevel/);
    assert.match(says('Error: provider text <script>'),MAY);
    assert.doesNotMatch(x.card().run?.issue||'',/provider text/);
    assert.match(says([confirmed]),MAY);
    assert.match(says('bot_off_published'),/assistant is off in HighLevel\. The automation is still published/);
    assert.equal(says(confirmed),'');
   }finally{x.db.close();}
  }
 });
});

describe('A STOP needs no current approval or revision',()=>{
 type Published=ReturnType<typeof published>;
 const send=(x:Published,extra:Record<string,unknown>={},by:Profile=p)=>incoming(x.db,by,{campaignId:x.c.id,
  revision:x.job.revision,locationId:p.locationId,contactId:'person',conversationId:'thread',provider:'ghl',pilot:false,
  atMs:Date.now(),messageId:'later',channel:'SMS',direction:'inbound',body:'STOP',to:p.lines[0],replyPermitted:false,
  suppressed:false,optOut:false,owner:'none',...extra}).decision;
 const rows=(x:Published)=>x.db.prepare(`SELECT o.location,o.contact,o.owner,s.source FROM ats_owner o
  LEFT JOIN ats_stop_source s USING(location,contact)`).all();
 const messages=(x:Published)=>x.db.prepare('SELECT count(*) FROM ats_message').pluck().get();
 const recorded=[{location:'demo',contact:'person',owner:'suppressed',source:'customer'}];
 const assigned=[{location:'demo',contact:'person',owner:'native_ghl',source:null}];
 const renewed={...p,permissionRevision:'second'};
 type Case={by?:Profile;extra?:Record<string,unknown>;first?:(x:Published)=>void};
 for(const [name,{by,extra,first}] of Object.entries<Case>({
  'a renewed grant':{by:renewed},
  'a disabled account':{by:{...p,enabled:false}},
  'a line that was moved':{by:{...p,lines:['+12025550199']}},
  'a changed domain':{by:{...p,domain:'other.example'}},
  'a revision with no run':{extra:{revision:99}},
  'the pilot copy after the move to production':{by:renewed,extra:{pilot:true}},
  'a paused campaign under a renewed grant':{by:renewed,first:x=>{x.pause(renewed);}},
  'an archived campaign under a renewed grant':{by:renewed,first:x=>{x.pause();x.hold();x.act('archive');}},
  'the CRM opt-out record under a renewed grant':{by:renewed,extra:{body:'what time?',optOut:true,suppressed:true}},
 })){
  it('records it once for that contact under '+name,()=>{
   const x=published();
   try{
    first?.(x);
    assert.equal(send(x,extra,by),'ignore');
    send(x,{...extra,messageId:'again'},by);
    // A pause has already handed the contact to a person, and that hold stays under the stop.
    // A CRM flag alone is nobody's own words, so only a person can lift it.
    assert.deepEqual(rows(x),[{...recorded[0],...(first?{owner:'human-suppressed'}:{}),
     ...(extra?.optOut?{source:'person'}:{})}]);
   }finally{x.db.close();}
  });
 }
 it('records a late or pilot-tagged "CODE stop" that carries no optOut flag',()=>{
  for(const extra of [{atMs:Date.now()-600000},{pilot:true}]){
   const x=published();
   try{
    const code=x.job.prefix+'-A-6QX9T4K2MP';
    assert.equal(send(x,{...extra,body:code,replyPermitted:true,messageId:'plain'}),'ignore');
    assert.deepEqual(rows(x),assigned);
    send(x,{...extra,body:code+' stop'});
    assert.deepEqual(rows(x),recorded);
   }finally{x.db.close();}
  }
 });
 it('still refuses anything that is not a stop from the old approval',()=>{
  const x=published();
  try{
   const before=messages(x),code=x.job.prefix+'-A-6QX9T4K2MP';
   for(const extra of [{body:code,replyPermitted:true},{body:'what time?',replyPermitted:true},{body:'what time?',suppressed:true}]){
    assert.equal(send(x,extra,renewed),'ignore');
    assert.equal(send(x,{...extra,revision:99}),'ignore');
   }
   assert.deepEqual([rows(x),messages(x)],[assigned,before]);
  }finally{x.db.close();}
 });
 it('keeps the contact, location and line checks in front of a stop',()=>{
  const x=published();
  try{
   assert.throws(()=>send(x,{locationId:'other'},renewed),/Invalid message/);
   for(const other of [{locationId:'other'},{companyId:'other'},{workspaceId:'other'}])
    assert.throws(()=>send(x,{locationId:other.locationId??p.locationId},{...renewed,...other}),{status:404});
   assert.throws(()=>send(x,{},{...renewed,pilotOnly:true,pilotContactIds:['someone-else']}),{status:403});
   for(const extra of [{to:'+12025550199'},{to:undefined},{direction:'outbound'},{channel:'Email'},{provider:'other'}])
    assert.equal(send(x,extra,renewed),'ignore');
   assert.deepEqual(rows(x),assigned);
  }finally{x.db.close();}
 });
});

describe('A renewed grant may stop, it may not start again',()=>{
 const renewed={...p,permissionRevision:'second'};
 const REVIEW={status:409,message:'This installation needs a fresh account review.'};
 type Published=ReturnType<typeof published>;
 const press=(x:Published,name='pause',by:Profile=renewed)=>command(x.db,by,{campaignId:x.c.id,command:name,revision:x.now().revision});
 // The box runs the queued job under the grant it was queued with.
 const box=(x:Published,operation:string,final:string,extra:Record<string,unknown>={},by:Profile=renewed)=>{
  const {job,fence}=lease(x.db,by,writer),refs={runId:job.runId,fence,bindings:{...job.bindings,published:false}};
  for(const name of ['deployment-hold',...operation?[operation]:[]])deployment(x.db,by,{...refs,operation:name,mode:'mutate',key:name});
  progress(x.db,by,{...refs,eventId:final.replace(' ','-'),final,...extra});
 };
 const refused=(x:Published)=>{
  assert.equal(x.now().status,'Paused');
  assert.throws(()=>press(x,'resume'),REVIEW);
  assert.equal(x.now().live,null);
  assert.equal(lease(x.db,renewed,writer).job,null);
 };
 for(const [name,steps] of Object.entries<(x:Published)=>void>({
  'on a published campaign':x=>{press(x);press(x);box(x,'','Paused');},
  'after Edit':x=>{press(x,'edit',p);press(x);press(x);box(x,'','Paused');},
  'after a failed Pause and another':x=>{
   press(x);press(x);
   box(x,'','Needs attention',{pauseState:'bot_off_published',botsOff:['agent']});
   press(x);box(x,'','Paused');
  },
  'after Archive and Restore':x=>{
   press(x);press(x);box(x,'','Paused');
   press(x,'archive');box(x,'deployment-archive','Archived');
   press(x,'restore');box(x,'deployment-restore','Paused');
  },
 })){
  it('refuses Resume '+name,()=>{
   const x=published();
   try{steps(x);refused(x);}finally{x.db.close();}
  });
 }
 it('still resumes when the grant was not renewed',()=>{
  const x=published();
  try{
   x.pause();x.hold();
   x.act('resume');
   assert.equal(lease(x.db,p,writer).job?.command,'resume');
  }finally{x.db.close();}
 });
 it('says to press Pause again in two minutes when an installer is still at work',()=>{
  const x=published();
  try{
   x.db.prepare('UPDATE ats_run SET untilMs=?').run(Date.now()+120000);
   x.pause(renewed);
   x.stopped();
   assert.match(x.card(renewed).run?.issue||'',/Press Pause again in two minutes\./);
   assert.equal(lease(x.db,renewed,writer).job,null);
   x.db.prepare('UPDATE ats_run SET untilMs=0').run();
   x.pause(renewed);
   assert.equal(lease(x.db,renewed,writer).job?.command,'pause');
  }finally{x.db.close();}
 });
});
