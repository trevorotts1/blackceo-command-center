import './_isolated-db';
import {readFileSync} from 'node:fs';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {transfer} from '../../src/lib/ad-to-text/transfer';
import Database from 'better-sqlite3';
import {inboundIssue,reportRoutes,requireRoute} from '../../src/lib/ad-to-text/receiver';
import {campaign,create,setup,digest,validCalendars,validPlan,type Profile} from '../../src/lib/ad-to-text/store';
import {bindingDigest,certify,command,draft,lease as claim,list,progress,submit,requireOwnedResources} from '../../src/lib/ad-to-text/jobs';
import {incoming,register,results,outcome,readOutcomeMapping,stopSource} from '../../src/lib/ad-to-text/events';
import {rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordHandoff} from '../../src/lib/ad-to-text/handoff';
import {resolveSignedInboundRoute} from '../../src/lib/ad-to-text/signed-inbound';
import {sellingStopped} from '../../src/lib/ad-to-text/responder-handoff';

import {deployment} from '../../src/lib/ad-to-text/deployment';
import {sync} from '../../src/lib/ad-to-text/sync';

const p:Profile={conversationResponder:'native_ghl',enabled:true,permissionRevision:'first',pilotOnly:false,tenantId:'sample-tenant',commandOrigin:'https://private.example',companyId:'example',ownerSubject:'owner',ownerChatId:'private',workspaceId:'sales',
 locationId:'demo',installationId:'local',domain:'page.example',lines:['+12025550123'],calendars:[],
 companyName:'Example',locationName:'Demo',guideBase:'',publicBase:'https://visits.example/api/ad-to-text'};
const approvals={plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false};
const lease=(db:ReturnType<typeof setup>,profile:Profile)=>claim(db,profile,{namePolicyVersion:'2'});
function fixture(){
 const db=setup(new Database(':memory:'));
 const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
  nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
  draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
 return {db,c,request:{revision:c.revision,approvals,capCents:0}};
}
const calendar={id:'calendar-one',name:'Review',url:'https://book.example/widget/bookings/review'};
function bookingAnswers(){return {offer:'Consultation',audience:'Local owners',line:p.lines[0],draft:'Can I book?',
 reply:'How can I help?',voice:'Warm',objection:'Listen',style:'2',owner:'Owner',backupOwner:'Backup',
 founder:'Sample',domain:p.domain,path:'/book',facts:'One session',timeZone:'America/New_York',
 goal:'book',calendarId:calendar.id,bookingLink:calendar.url,reentry:'once-per-campaign'};}
function publish(db:ReturnType<typeof setup>,route:{workflowApi?:string;workflowDriver?:string}={}, profile:Profile=p, kit?:unknown[],tag=''){
 const {job,fence}=lease(db,profile);
 const refs={runId:job.runId,fence};
 db.prepare('DELETE FROM ats_routes').run();
 assert.throws(()=>requireRoute(db,profile,job));
 reportRoutes(db,profile,{pilot:profile.pilotOnly,contactDigest:digest(JSON.stringify([...(profile.pilotContactIds||[])].sort())),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}
 ]});
 assert.throws(()=>requireRoute(db,profile,{...job,revision:job.revision+1}));
 const bindings={...route,funnelId:'funnel'+tag,funnelFolderId:'folder'+tag,stepId:'step'+tag,pageId:'page'+tag,workflowId:'workflow'+tag,agentId:'agent'+tag,
   workflowDigest:'workflow-digest',pageContentDigest:'page-digest',skill44Receipt:'receipt',url:'https://'+profile.domain+job.answers.path};
 const prepare=job.command==='install'?'deployment-prepare':'deployment-resume-ready';
 for(const operation of [prepare,'deployment-open']){
  deployment(db,profile,{...refs,operation,mode:'mutate',key:operation,bindings});
 }
 assert.equal(campaign(db,profile,job.campaignId).live,null);
 progress(db,profile,{...refs,eventId:'publish',bindings:{...bindings,published:true},...(kit===undefined?{}:{kit}),final:'Published'});
 return job;
}
describe('Ad to Text control plane',()=>{
 it('retains the server name policy across edits and cannot upgrade an existing draft by injection',()=>{
  const {db,c}=fixture();
  try{
   const answers=JSON.parse(c.answers);
   assert.equal(answers.namePolicyVersion,'2');
   const update={revision:c.revision,step:1,answers:{...answers,namePolicyVersion:'99'}};
   Object.freeze(update.answers);
   draft(db,c,update);
   assert.equal(JSON.parse(campaign(db,p,c.id).answers).namePolicyVersion,'2');
   const legacy=create(db,p,{...answers,path:'/old-draft'});
   db.prepare("UPDATE ats_campaign SET answers=json_remove(answers,'$.namePolicyVersion') WHERE id=?").run(legacy.id);
   draft(db,campaign(db,p,legacy.id),{...update,answers:{...answers,namePolicyVersion:'2'}});
   assert.equal(Object.hasOwn(JSON.parse(campaign(db,p,legacy.id).answers),'namePolicyVersion'),false);
  }finally{db.close();}
 });
 it('leases legacy work past an older v2 job without changing its approval or fence',()=>{
  const {db,c,request}=fixture();
  try{
   const approved=submit(db,c,p,request);
   const legacy=create(db,p,{...JSON.parse(c.answers),path:'/legacy'});
   db.prepare("UPDATE ats_campaign SET answers=json_remove(answers,'$.namePolicyVersion') WHERE id=?").run(legacy.id);
   const old=submit(db,campaign(db,p,legacy.id),p,request);
   db.prepare('UPDATE ats_run SET updated=1 WHERE id=?').run(approved.runId);
   const frozen=()=>db.prepare('SELECT job,status,fence,untilMs FROM ats_run WHERE id=?').get(approved.runId);
   const before=frozen();
   for(const value of [null,2,'3','',true])assert.throws(()=>claim(db,p,{namePolicyVersion:value}),/Update your installer/);
   assert.equal(claim(db,p).job.runId,old.runId);
   assert.deepEqual(frozen(),before);
   db.prepare("UPDATE ats_run SET status='Built',untilMs=0 WHERE id=?").run(old.runId);
   assert.equal(claim(db,p).job,null);
   assert.deepEqual(frozen(),before);
   assert.equal(claim(db,p,{namePolicyVersion:'2'}).job.runId,approved.runId);
  }finally{db.close();}
 });
 it('refuses malformed saved versions before fencing and keeps a capable writer moving',()=>{
  const {db,c,request}=fixture();
  try{
   for(const [index,value] of [null,2,'3'].entries()){
    const extra=create(db,p,{...JSON.parse(c.answers),path:'/invalid-'+index});
    const id=submit(db,extra,p,request).runId;
    db.prepare("UPDATE ats_run SET updated=1,job=json_set(job,'$.answers.namePolicyVersion',json(?)) WHERE id=?").run(JSON.stringify(value),id);
   }
   const approved=submit(db,c,p,request);
   assert.equal(claim(db,p).job,null);
   assert.equal(claim(db,p,{namePolicyVersion:'2'}).job.runId,approved.runId);
   assert.equal((db.prepare("SELECT count(*) n FROM ats_run WHERE updated=1 AND status='Building' AND fence IS NULL").get() as {n:number}).n,3);
  }finally{db.close();}
 });
 it('preserves a v2 pause for old writers but requires v2 when rendering the saved plan again',()=>{
  const {db,c,request}=fixture();
  try{
   submit(db,c,p,request);
   publish(db);
   command(db,p,{command:'pause',campaignId:c.id,revision:c.revision});
   const pause=claim(db,p);
   assert.equal(pause.job.command,'pause');
   const held={runId:pause.job.runId,fence:pause.fence,bindings:{...pause.job.bindings,published:false}};
   deployment(db,p,{...held,operation:'deployment-hold',mode:'mutate',key:'hold'});
   progress(db,p,{...held,final:'Paused',eventId:'pause'});
   command(db,p,{command:'resume',campaignId:c.id,revision:campaign(db,p,c.id).revision});
   assert.equal(claim(db,p).job,null);
   const resumed=claim(db,p,{namePolicyVersion:'2'}).job;
   assert.equal(resumed.command,'resume');
   assert.equal(resumed.answers.namePolicyVersion,'2');
  }finally{db.close();}
 });
 it('records an opt-out in the customer\'s own words and refuses it as an opening text',()=>{
  const {db,c,request}=fixture();
  try{
   assert.throws(()=>validPlan(p,{...JSON.parse(c.answers),line:p.lines[0],domain:p.domain,path:'/x',draft:'Please stop texting me'}),
    /tells the system to stop texting/);
   submit(db,c,p,request);
   publish(db);
   const text=(messageId:string,body:string)=>incoming(db,p,{campaignId:c.id,revision:c.revision,locationId:p.locationId,
    contactId:'person',conversationId:'thread',provider:'ghl',pilot:false,atMs:Date.now(),messageId,channel:'SMS',
    direction:'inbound',body,to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none'}).decision;
   const owner=()=>db.prepare('SELECT owner FROM ats_owner WHERE contact=?').get('person');
   // The customer's own words are not answered; the private receiver holds them. A stop command is recorded.
   assert.equal(text('own-words','por favor no me escriban m\u00e1s'),'ignore');
   assert.equal(owner(),undefined);
   assert.equal(text('command','STOP'),'ignore');
   assert.deepEqual(owner(),{owner:'suppressed'});
  }finally{db.close();}
 });
 // The receiver's payload for a held contact: no reply, not suppressed, no opt-out.
 it('sends nothing to a held contact, records no opt-out, and answers again after the release',()=>{
  const {db,c,request}=fixture();
  try{
   submit(db,c,p,request);
   const job=publish(db), at=Date.now();
   let n=0;
   const send=(body:string,replyPermitted:boolean)=>incoming(db,p,{campaignId:c.id,revision:c.revision,
    locationId:p.locationId,contactId:'person',conversationId:'thread',provider:'ghl',pilot:false,atMs:at+ ++n,
    messageId:'held-'+n,channel:'SMS',direction:'inbound',body,to:p.lines[0],replyPermitted,suppressed:false,
    optOut:false,owner:'none'}).decision;
   const code=c.prefix+'-A-6QX9T4K2MP';
   register(db,p,{visitScope:job.visitScope,origin:'https://'+p.domain,code});
   assert.equal(send('please remove me',false),'ignore');
   assert.equal(send(code,false),'ignore');
   assert.equal(db.prepare('SELECT count(*) n FROM ats_owner').pluck().get(),0);
   assert.equal(send(code,true),'claimed');
  }finally{db.close();}
 });
 it('stores who made each stop, lets a person win, and reads a stop with no source as a person\'s',()=>{
  const file=join(tmpdir(),'ats-stop-source-'+process.pid+'.sqlite');
  const {c,request}=fixture();
  let db=setup(new Database(file));
  try{
   const made=create(db,p,JSON.parse(c.answers));
   submit(db,made,p,request);
   publish(db);
   let n=0;
   const stop=(contactId:string,body:string,suppressed=false)=>incoming(db,p,{campaignId:made.id,revision:made.revision,
    locationId:p.locationId,contactId,conversationId:'t-'+contactId,provider:'ghl',pilot:false,atMs:Date.now()+ ++n,
    messageId:'stop-'+n,channel:'SMS',direction:'inbound',body,to:p.lines[0],replyPermitted:!suppressed,suppressed,
    optOut:false,owner:'none'}).decision;
   const by=(contact:string)=>stopSource(db,p.locationId,contact);
   stop('texted','STOP');
   stop('switched','hello',true);
   stop('both','hello',true); stop('both','STOP');
   stop('later','STOP'); stop('later','hello',true);
   assert.deepEqual(['texted','switched','both','later','nobody'].map(by),['customer','person','person','customer',undefined]);
   // A database from before sources: the stop rows survive and count as a person's.
   db.exec('DROP TABLE ats_stop_source');
   db.close();
   db=setup(new Database(file));
   assert.equal(by('texted'),'person');
   stop('texted','STOP');
   assert.equal(by('texted'),'person');
   // A lifted stop does not leave its source behind.
   db.prepare("DELETE FROM ats_owner WHERE contact='switched'").run();
   stop('switched','STOP');
   db.close();
   db=setup(new Database(file));
   assert.equal(by('switched'),'customer');
  }finally{db.close(); rmSync(file,{force:true});}
 });
 it('keeps a human takeover on the claimed thread after a newer record-only text',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db);
  const at=Date.now();
  const thread={campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',
   conversationId:'thread',provider:'ghl',pilot:false};
  function text(messageId:string,code:string,atMs:number){
   register(db,p,{visitScope:job.visitScope,origin:'https://'+p.domain,code});
   return incoming(db,p,{...thread,atMs,messageId,channel:'SMS',direction:'inbound',body:code,
    to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none'}).decision;
  }
  assert.equal(text('first',c.prefix+'-A-6QX9T4K2MP',at),'claimed');
  assert.equal(text('second',c.prefix+'-B-6QX9T4K2MR',at+1),'record-only');
  const takeover=outcome(db,p,{...thread,confirmed:true,kind:'handoff',atMs:at+2,eventId:'takeover',objectId:'task'});
  assert.equal(takeover.accepted,true);
  assert.deepEqual(db.prepare('SELECT owner FROM ats_owner WHERE campaign=? AND contact=?').get(c.id,thread.contactId),
   {owner:'human'});
  db.close();
 });
 it('binds close assistance, payment and cumulative refunds to an approved order and original conversation',()=>{
  const db=setup(new Database(':memory:'));
  try{
   const answers={destination:'https://offer.example/',price:'$100',terms:'One payment',
    paymentSource:'Convert and Flow Go High Level orders',successEvent:'Order paid'};
   const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'close',facts:'One session',...answers,
    owner:'Sales',backupOwner:'Support',draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',
    objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
   submit(db,c,p,{revision:c.revision,approvals,capCents:0});
   const job=publish(db);
   const code=c.prefix+'-A-6QX9T4K2MP';
   register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
   const scope={locationId:c.location,campaignId:c.id,revision:job.revision,contactId:'a',
    conversationId:'thread',provider:'ghl',pilot:false};
   const at=Date.now();
   assert.equal(incoming(db,p,{...scope,atMs:at,messageId:'first',body:code,to:p.lines[0],channel:'SMS',
    direction:'inbound',suppressed:false,optOut:false,owner:'none',replyPermitted:true}).decision,'claimed');
   const mapping={...scope,schema:'ats.outcome-mapping.v1',settlementTransactionId:'txn'};
   assert.deepEqual(readOutcomeMapping(db,p,mapping).plan.answers,answers);
   const ref='b'.repeat(64),eventId='assisted:'+ref;
   const assisted={...scope,confirmed:true,kind:'assisted',eventId,atMs:at,objectId:'out',
    evidence:{schema:'ats.outcome-evidence.v1',companyId:p.companyId,...scope,source:'ghl',eventId,
     kind:'assisted',atMs:at,evidenceRef:'ghl:'+ref}};
   const {pilot,provider,...evidence}=assisted.evidence;
   assert.equal(outcome(db,p,{...assisted,evidence}).accepted,true);
   const settlement={schema:'ats.settlement.v1',paymentSource:answers.paymentSource,successEvent:answers.successEvent,
    transactionId:'txn',orderId:'order',paidMinor:10000,refundedMinor:0,createdMs:at,updatedMs:at};
   const paid={...scope,confirmed:true,kind:'paid',amount:10000,currency:'USD',objectId:'txn',eventId:'paid:txn',
    atMs:at,eventVersion:at,settlement};
   const post=(b:Record<string,unknown>)=>db.transaction(()=>outcome(db,p,b))();
   for(const bad of [{settlement:undefined},{provider:'other'},{eventVersion:1},{revision:undefined},
    {historical:true},{amount:500},{currency:'EUR'},{settlement:{...settlement,successEvent:'Other'}},
    {settlement:{...settlement,paymentSource:'Different'}},{settlement:{...settlement,paidMinor:9000}},
    {settlement:{...settlement,transactionId:'other'}},{settlement:{...settlement,refundedMinor:10000}}]){
    assert.equal(post({...paid,...bad}).accepted,false);
   }
   assert.throws(()=>post({...paid,pilot:true}));
   assert.equal(post(paid).accepted,true);
   assert.deepEqual(post(paid),{accepted:false,duplicate:true});
   assert.throws(()=>post({...paid,settlement:{...settlement,orderId:'other'}}));
   assert.equal(sellingStopped(db,c.location,scope.contactId,c.id,false),true);
   db.prepare('DELETE FROM ats_owner').run();
   db.prepare('UPDATE ats_campaign SET live=NULL,answers=?').run(JSON.stringify({goal:'guide'}));
   const frozen=readOutcomeMapping(db,p,mapping).plan;
   assert.equal('settled' in frozen&&frozen.settled,true);
   assert.deepEqual(frozen.answers,answers);
   assert.equal(frozen.entryAtMs,at);
   for(const bad of [{contactId:'b'},{conversationId:'other'},{settlementTransactionId:'other'},{revision:job.revision+1}]){
    assert.throws(()=>readOutcomeMapping(db,p,{...mapping,...bad}));
   }
   const refund=(amount:number,updatedMs:number)=>({...paid,kind:'refunded',amount,objectId:'refund:txn',relatedObjectId:'txn',
    eventId:'refunded:txn:'+updatedMs,eventVersion:updatedMs,atMs:updatedMs,settlement:{...settlement,updatedMs,refundedMinor:amount}});
   const partial=refund(3000,at);
   for(const bad of [{currency:'EUR'},{amount:3500},{settlement:{...partial.settlement,orderId:'other'}},
    {settlement:{...partial.settlement,paidMinor:12000}},{objectId:'another'},{contactId:'b'}])
    assert.equal(post({...partial,...bad}).accepted,false);
   assert.equal(post(partial).accepted,true);
   assert.deepEqual(post(partial),{accepted:false,duplicate:true});
   assert.throws(()=>post({...partial,settlement:{...partial.settlement,orderId:'other'}}));
   assert.equal(sellingStopped(db,c.location,scope.contactId,c.id,false),true);
   assert.throws(()=>post(refund(6000,at)));
   const next=at+1;
   assert.equal(post(refund(2000,next)).accepted,false);
   assert.equal(post(refund(10000,next)).accepted,true);
   assert.equal(sellingStopped(db,c.location,scope.contactId,c.id,false),false);
   assert.equal(db.prepare('SELECT COUNT(*) n FROM ats_owner').pluck().get(),0);
   assert.deepEqual(results(db,c,new URLSearchParams()).money,[{currency:'USD',grossMinor:10000,refundsMinor:10000,netMinor:0}]);
  }finally{db.close()}
 });
 it('allows registered record-only payment attribution without trusting unverified messages',()=>{
  const {db,c}=fixture();
  const at=Date.now()-1000;
  const external={...p,conversationResponder:'crm_sender_pro' as const};
  for(const attribution of ['registered','unverified']){
   db.prepare(`INSERT INTO ats_message(location,provider,message,campaign,revision,contact,thread,code,variant,decision,atMs,observedAtMs,pilot,attribution)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p.locationId,'ghl',attribution,c.id,c.revision,attribution,'thread',
     c.prefix+'-A-6QX9T4K2MP','A','record-only',at,at,0,attribution);
   const payment=outcome(db,external,{campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:attribution,
    conversationId:'thread',pilot:false,provider:'ghl',confirmed:true,kind:'paid',amount:9900,currency:'USD',
    atMs:at+1,objectId:attribution,eventId:'payment-'+attribution});
   assert.equal(payment.accepted,attribution==='registered');
  }
  assert.equal(results(db,c,new URLSearchParams()).totals.sales,1);
  db.close();
 });
 it('accepts only complete unique calendar entries from the provisioned profile shape',()=>{
  assert.equal(validCalendars([]),true);
  assert.equal(validCalendars([calendar]),true);
  assert.equal(validCalendars([{...calendar,name:'Review '}]),true);
  assert.equal(validCalendars([calendar,{...calendar}]),false);
  assert.equal(validCalendars([{...calendar,extra:'field'}]),false);
  assert.equal(validCalendars([{...calendar,name:7}]),false);
 });
 it('requires one matching connected calendar for booking',()=>{
  const answers=bookingAnswers();
  assert.doesNotThrow(()=>validPlan({...p,calendars:[calendar]},answers));
  assert.throws(()=>validPlan({...p,calendars:[calendar,{...calendar}]},answers),/Choose the calendar that matches your booking link/);
 });
 it('uses fixed-offset local midnight for non-booking reports on every supported runtime',()=>{
  const {db,c}=fixture();
  try{
   const insert=db.prepare("INSERT INTO ats_traffic VALUES (?,1,?,'view',?,0,?)");
   const midnight=Date.parse('2026-12-26T18:30:00Z');
   for(const delta of [-1,0,86400000-1,86400000])insert.run(c.id,String(delta),midnight+delta,String(delta));
   const report=results(db,{...c,answers:JSON.stringify({timeZone:'+05:30'})},
    new URLSearchParams({from:'2026-12-27',to:'2026-12-27'}));
   assert.equal(report.timeZone,'+05:30');
   assert.equal(report.totals.pageViews,2);
  }finally{db.close();}
 });
 it('rejects fixed-offset booking time zones while preserving non-booking profiles',()=>{
  const profile={...p,calendars:[calendar]};
  assert.throws(()=>validPlan(profile,{...bookingAnswers(),timeZone:'+05:00'}),/Choose your time zone/);
  assert.doesNotThrow(()=>validPlan(profile,{offer:'Consultation',audience:'Local owners',line:p.lines[0],
   draft:'Can I learn more?',reply:'How can I help?',voice:'Warm',objection:'Listen',style:'2',owner:'Owner',
   backupOwner:'Backup',founder:'Sample',domain:p.domain,path:'/offer',facts:'One session',timeZone:'+05:00',
   goal:'guide',price:'100',nextStep:'Read',destination:'https://offer.example/',reentry:'once-per-campaign'}));
 });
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
  const repeated=incoming(db,pilot,event);
  assert.equal('duplicate' in repeated && repeated.duplicate,true);
  assert.equal(incoming(db,pilot,{...event,messageId:'unproven',owner:'native_ghl'}).decision,'record-only');
  assert.equal(incoming(db,pilot,{...event,messageId:'wrong-bot',owner:'native_ghl',activeAgentId:'another-agent'}).decision,'record-only');
  const restarted=incoming(db,pilot,{...event,messageId:'two',owner:'native_ghl',activeAgentId:'agent'});
  assert.equal(restarted.decision,'claimed');
  assert.equal('pilotRestart' in restarted && restarted.pilotRestart,true);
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
 it('rejects Priority Code-like draft references and keeps ordinary punctuation and hyphenated words',()=>{
  for(const invalid of ['Ask about BR7K- today','Get our free-4-all plan','Priority code: BR7K-A-6QX9T4K2MP']){
   const {db,c}=fixture();
   draft(db,c,{revision:c.revision,answers:{...JSON.parse(c.answers),draft:invalid},step:1});
   const current=campaign(db,p,c.id);
   assert.throws(()=>submit(db,current,p,{revision:current.revision,approvals,capCents:0}),/Leave the code out/);
   assert.equal((db.prepare('SELECT count(*) AS n FROM ats_run').get() as {n:number}).n,0);
   db.close();
  }
  const {db,c}=fixture();
  draft(db,c,{revision:c.revision,answers:{...JSON.parse(c.answers),draft:'Hi! Me + you & 50% off? Our free-form plan is well-known.'},step:1});
  const current=campaign(db,p,c.id);
  assert.doesNotThrow(()=>submit(db,current,p,{revision:current.revision,approvals,capCents:0}));
  db.close();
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
 for(const action of ['resume','install','superseded','unprepared'] as const){
  it('holds only authorized resources after an interrupted activation ('+action+')',()=>{
   const {db,c,request}=fixture();
   submit(db,c,p,request);
   const act=(commandName:string,profile=p)=>command(db,profile,{campaignId:c.id,command:commandName,revision:campaign(db,p,c.id).revision});
   if(action!=='install'){
    publish(db);
    act('pause');
    const first=lease(db,p);
    const held={runId:first.job.runId,fence:first.fence,bindings:{...first.job.bindings,published:false}};
    deployment(db,p,{...held,operation:'deployment-hold',mode:'mutate',key:'hold'});
    progress(db,p,{...held,eventId:'held',final:'Paused'});
    act('resume');
   }
   const {job,fence}=lease(db,p);
   const refs={runId:job.runId,fence};
   const bindings=action==='install'?{funnelId:'f',funnelFolderId:'folder',pageId:'page',stepId:'step',agentId:'agent',
    workflowId:'workflow',pageContentDigest:'page-digest',workflowDigest:'workflow-digest',skill44Receipt:'receipt',
    url:'https://'+p.domain+job.answers.path,workflowApi:'managed',workflowDriver:'skill44-draft',unexpected:'omit'}:job.bindings;
   if(action==='install')reportRoutes(db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
    {campaignId:c.id,prefix:c.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
   if(action!=='unprepared')deployment(db,p,{...refs,bindings,operation:action==='install'?'deployment-prepare':'deployment-resume-ready',key:'ready',mode:'mutate'});
   act('pause',action==='superseded'?{...p,permissionRevision:'other'}:p);
   assert.equal(campaign(db,p,c.id).live,null);
   assert.throws(()=>deployment(db,p,{...refs,bindings,operation:'deployment-open',mode:'mutate',key:'late'}));
   assert.throws(()=>progress(db,p,{...refs,eventId:'late',final:'Published',bindings:{...bindings,published:true}}));
   assert.equal(lease(db,p).job,null);
   db.prepare('UPDATE ats_run SET untilMs=0 WHERE id=?').run(job.runId);
   const replacement=lease(db,p);
   if(action==='superseded'||action==='unprepared'){
    assert.equal(replacement.job,null);
    assert.equal(campaign(db,p,c.id).status,'Needs attention');
    // After lease expiry the interrupted run must not become a fallback target.
    assert.throws(()=>act('archive'),{status:409});
    if(action==='unprepared'){
     assert.throws(()=>act('pause'),{status:409});
     assert.equal(campaign(db,p,c.id).runId,job.runId);
     assert.equal(lease(db,p).job,null);
    }else{
     // Stopping may move to a refreshed grant: the bot must not stay on.
     const refreshed={...p,permissionRevision:'other'};
     act('pause',refreshed);
     const recovered=lease(db,refreshed);
     assert.equal(recovered.job?.command,'pause');
     assert.equal(recovered.job.sourceRunId,job.runId);
     assert.equal(bindingDigest(recovered.job.bindings),bindingDigest(bindings));
    }
    return;
   }
   assert.equal(replacement.job?.command,'pause');
   assert.equal(replacement.job.sourceRunId,job.runId);
   assert.equal(act('pause').runId,replacement.job.runId);
   assert.equal(bindingDigest(replacement.job.bindings),bindingDigest(bindings));
   assert.equal(replacement.job.bindings.unexpected,undefined);
   const hold={runId:replacement.job.runId,fence:replacement.fence,bindings:{...replacement.job.bindings,published:false}};
   deployment(db,p,{...hold,operation:'deployment-hold',mode:'mutate',key:'stop'});
   progress(db,p,{...hold,eventId:'stopped',final:'Paused'});
   assert.equal(campaign(db,p,c.id).status,'Paused');
   assert.equal(campaign(db,p,c.id).live,null);
  });
 }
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
  const observed={campaignId:c.id,revision:first.revision,locationId:c.location,contactId:'one',
    conversationId:'thread',pilot:false,provider:'ghl',atMs:event.atMs,confirmed:true};
  const requestMapping={...observed,schema:'ats.outcome-mapping.v1'};
  assert.equal(readOutcomeMapping(db,p,requestMapping).plan.goal,'guide');
  assert.throws(()=>readOutcomeMapping(db,p,{...requestMapping,conversationId:'other'}));
  for(const k of ['historical','recordOnly','reconciled']){
   const unknown={...observed,kind:'qualified',objectId:'one',eventId:'unknown-'+k,[k]:true};
   assert.deepEqual(outcome(db,p,unknown),{accepted:false,review:true});
  }
  const ref='a'.repeat(64), eventId='assisted:'+ref;
  const reported={...observed,kind:'assisted',objectId:'item',eventId,
   evidence:{schema:'ats.outcome-evidence.v1',companyId:p.companyId,locationId:c.location,campaignId:c.id,
    revision:first.revision,conversationId:'thread',contactId:'one',eventId,source:'ghl',kind:'assisted',
    atMs:event.atMs,evidenceRef:'ghl:'+ref}};
  assert.deepEqual(outcome(db,p,{...reported,historical:true,recordOnly:true}),{accepted:false,review:true});
  assert.equal(db.prepare('SELECT 1 FROM ats_outcome').get(),undefined);
  assert.equal(outcome(db,p,reported).accepted,true);
  assert.deepEqual(outcome(db,p,{...reported,evidence:undefined,historical:true}),{accepted:false,duplicate:true});
  assert.deepEqual(db.prepare('SELECT COUNT(*) n FROM ats_outcome').get(),{n:1});
  assert.throws(()=>outcome(db,p,{...reported,contactId:'other'}));
 });
 it('pins a template change to the paused workflow and refuses drift or a new identity',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const source=publish(db,{workflowApi:'v3'});
  const saved={responderDigest:'b'.repeat(64),workflowDigest:'a'.repeat(64),workflowFolderId:'folder',agentName:'first'};
  db.prepare('UPDATE ats_run SET bindings=json_patch(bindings,?) WHERE id=?').run(JSON.stringify(saved),source.runId);
  command(db,p,{command:'edit',campaignId:c.id,revision:c.revision});
  const edit=campaign(db,p,c.id);
  draft(db,edit,{revision:edit.revision,step:0,answers:{...JSON.parse(edit.answers),style:'1'}});
  const changed=campaign(db,p,c.id);
  assert.throws(()=>submit(db,changed,p,{...request,revision:changed.revision}),/Pause the current/);
  assert.equal(campaign(db,p,c.id).live,source.runId);
  command(db,p,{command:'pause',campaignId:c.id,revision:changed.revision});
  const pause=lease(db,p);
  const held={runId:pause.job.runId,fence:pause.fence,bindings:{...pause.job.bindings,published:false}};
  deployment(db,p,{...held,operation:'deployment-hold',mode:'mutate',key:'hold'});
  progress(db,p,{...held,final:'Paused',eventId:'pause'});
  const paused=campaign(db,p,c.id);
  command(db,p,{command:'edit',campaignId:c.id,revision:paused.revision});
  const next=campaign(db,p,c.id);
  submit(db,next,p,{...request,revision:next.revision});
  const {job,fence}=lease(db,p);
  assert.equal(job.answers.style,'1');
  assert.equal(job.bindings.templateSourceRevision,source.revision);
  assert.equal(job.bindings.workflowId,'workflow');
  const body={runId:job.runId,fence,operation:'deployment-prepare',key:'prepare',mode:'mutate'};
  const approved={...held.bindings,workflowDigest:'c'.repeat(64),pageId:'new-page',pageContentDigest:'new-content',skill44Receipt:'new-receipt'};
  for(const swap of [{workflowId:'other'},{agentId:'other'},{workflowDigest:saved.workflowDigest},{workflowFolderId:'elsewhere'}]){
   assert.throws(()=>deployment(db,p,{...body,bindings:{...approved,...swap}}),/existing responder/);
  }
  assert.throws(()=>deployment(db,p,{...body,bindings:approved}),/receiver/);
  reportRoutes(db,p,{pilot:false,contactDigest:digest(JSON.stringify([])),observed:Date.now(),routes:[
   {campaignId:c.id,prefix:c.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}
  ]});
  deployment(db,p,{...body,bindings:approved});
  assert.equal(campaign(db,p,c.id).live,null);
  assert.equal(JSON.parse((db.prepare('SELECT job FROM ats_run WHERE id=?').get(source.runId) as {job:string}).job).answers.style,'2');
 });
 it('reports the install revision for live disclosure and delivery-readback warnings after resume',()=>{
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
  const observed=Date.now()+10;
  reportRoutes(db,p,{pilot:p.pilotOnly,contactDigest:digest(JSON.stringify([])),observed,routes:[
   {campaignId:c.id,prefix:c.prefix,number:p.lines[0],revision:resumed.revision,expires:Date.now()+90000}
  ],inboundIssues:[{campaignId:c.id,revision:resumed.revision,reason:'delivery_readback_missing',observed}]});
  const listed=list(db,p,c.id,'fixture-csrf');
  assert.equal(listed.liveRevision,resumed.revision);
  assert.deepEqual(listed.inboundIssue,{reason:'delivery_readback_missing',observed});
  let later=observed;
  const report=(reasons:string[])=>reportRoutes(db,p,{pilot:p.pilotOnly,contactDigest:digest(JSON.stringify([])),
   observed:++later,routes:[{campaignId:c.id,prefix:c.prefix,number:p.lines[0],revision:resumed.revision,
   expires:Date.now()+90000}],inboundIssues:reasons.map(reason=>({campaignId:c.id,revision:resumed.revision,reason,observed}))});
  // Both orders: one reason never hides that there is another, and the more urgent one is shown.
  for(const [reasons,shown] of [[['delivery_readback_missing','stop-unclear'],'delivery_readback_missing'],
    [['stop-unclear','delivery_readback_missing'],'delivery_readback_missing'],
    [['stop-unclear','stop-not-enforced'],'stop-not-enforced']] as const){
   report([...reasons]);
   assert.deepEqual(list(db,p,c.id,'fixture-csrf').inboundIssue,{reason:shown,observed,more:true});
  }
  report(['stop-unclear']);
  assert.deepEqual(list(db,p,c.id,'fixture-csrf').inboundIssue,{reason:'stop-unclear',observed});
  assert.throws(()=>report(['stop-unclear','stop-unclear']));
  assert.throws(()=>report(['something-else']));
 });
 const receiverReport=(db:ReturnType<typeof setup>,observed:number,inboundIssues?:object[])=>reportRoutes(db,p,{pilot:p.pilotOnly,
  contactDigest:digest(JSON.stringify([])),observed,routes:[{campaignId:'sample',prefix:'ABCD',number:p.lines[0],revision:1,expires:Date.now()+90000}],
  ...(inboundIssues&&{inboundIssues})});
 const issue=(reason:string,observed:number)=>({campaignId:'sample',revision:1,reason,observed});
 it('still takes route reports from a receiver that knows nothing about stops',()=>{
  const db=setup(new Database(':memory:'));
  try{
   const now=Date.now();
   assert.deepEqual(receiverReport(db,now-2),{acknowledged:true});
   receiverReport(db,now-1,[issue('delivery_readback_missing',now-1)]);
   assert.deepEqual(inboundIssue(db,p,'sample',1),{reason:'delivery_readback_missing',observed:now-1});
   receiverReport(db,now,[]);
   assert.equal(inboundIssue(db,p,'sample',1),undefined);
  }finally{db.close();}
 });
 it('takes both issues for one campaign, shows the stop first and says there is another',()=>{
  const db=setup(new Database(':memory:'));
  try{
   const now=Date.now();
   const both=[issue('delivery_readback_missing',now),issue('stop-not-enforced',now)];
   assert.deepEqual(receiverReport(db,now,both),{acknowledged:true});
   assert.deepEqual(inboundIssue(db,p,'sample',1),{reason:'stop-not-enforced',observed:now,more:true});
   assert.throws(()=>receiverReport(db,now+1,[...both,both[1]]));
   assert.throws(()=>receiverReport(db,now+2,[issue('anything-else',now)]));
  }finally{db.close();}
 });
 it('rejects certified ad kits with malformed, blank or non-string copy',()=>{
  const evidence={folder:'f',page:'p',workflow:'w',nativeTranslation:'n',firstTurn:'1',secondTurn:'2',device:'d',goal:'g',isolation:'i',recovery:'r',reviewer:'v'};
  const build=(changes?:(item:Record<string,unknown>)=>void)=>{
   const {db,c,request}=fixture();
   submit(db,c,p,request);
   const answers=JSON.parse(c.answers) as {path:string};
   const kit=['A','B','C','D'].map((variant,index)=>({variant,width:1080,height:index<2?1920:1080,
    headline:'Headline '+variant,body:'Body '+variant,imageUrl:'https://'+p.domain+'/media/'+variant+'.png',
    url:'https://'+p.domain+answers.path+'?creative='+variant+'&revision='+c.revision}));
   if(changes)kit.forEach(changes);
   const job=publish(db,{},p,kit);
   return {db,job,body:{runId:job.runId,planDigest:job.planDigest,firstReplies:1,score:9,evidence}};
  };
  const cases:[string,(item:Record<string,unknown>)=>void,RegExp][]=[
   ['empty headline',item=>{if(item.variant==='A')item.headline='';},/Finish your four ads first/],
   ['blank body',item=>{if(item.variant==='B')item.body='   ';},/Finish your four ads first/],
   ['non-string headline',item=>{if(item.variant==='C')item.headline=42;},/Finish your four ads first/],
   ['non-string body',item=>{if(item.variant==='D')item.body=null;},/Finish your four ads first/],
  ];
  for(const [name,changes,expected] of cases){
   const {db,body}=build(changes);
   assert.throws(()=>certify(db,p,body),expected,name);
  }
  const valid=build();
  assert.deepEqual(certify(valid.db,p,valid.body),{ok:true});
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
 it('accepts metadata references and retries each handoff step without rewriting or renewing authority',()=>{
  const {db,c,request}=fixture();
  const {runId}=submit(db,c,p,request);
  const {job,fence}=lease(db,p);
  progress(db,p,{runId:job.runId,fence,eventId:'saved',bindings:{fragment:'<section>Demo</section>'},
   kit:['A','B','C','D'].map(variant=>({variant})),final:'Built'});
  const opened=transfer(db,p,c,'transfer',request);
  const {transferId}=opened;
  const writes=()=>db.prepare('SELECT total_changes() AS n').get();
  function unchanged(action:()=>unknown){
   const before=writes();
   const result=action();
   assert.deepEqual(writes(),before);
   return result;
  }
  assert.deepEqual(unchanged(()=>transfer(db,p,c,'transfer',request)),opened);
  const resources={funnelFolderId:'folder',mediaFolderId:'media',workflowFolderId:'flows',funnelId:'funnel',
   stepId:'step',pageId:'page',agentId:'agent',workflowId:'workflow',url:'https://'+p.domain+job.answers.path};
  const receipt={schema:'ad-to-text.return.v1',mode:'transfer',transferId,importId:'return',companyId:c.company,
   locationId:c.location,workspaceId:c.workspace,runId,campaignId:c.id,revision:c.revision,planDigest:job.planDigest,
   operations:[{name:'publish',status:'done',evidenceRef:'publish-check'}],outcomes:[],unresolved:[],
   evidenceRefs:['authorizationRef-fixture','metadata:folder-check'],resourceBindings:resources};
  const send=(value:unknown)=>transfer(db,p,c,'import',{...request,receipt:value});
  for(const bad of [{apiKey:'example'},{privateAssetBase64:'example'},{operations:[{apiKey:'example'}]},
   {outcomes:[{detail:{access_key:'example'}}]},{operations:[{rawConversation:'example'}]},
   {resourceBindings:{...resources,privateAsset:'example'}},{resourceBindings:{...resources,url:'https://other.invalid/path'}},
   ...['Bearer x','Authorization: Basic example','data:text/plain,abc','javascript:x','<b>','__proto__'].map(v=>({evidenceRefs:[v]}))]){
   unchanged(()=>assert.throws(()=>send({...receipt,...bad})));
  }
  unchanged(()=>assert.throws(()=>transfer(db,{...p,conversationResponder:'openclaw'},c,'import',{...request,receipt})));
  const first=send(receipt);
  const reordered={...receipt,resourceBindings:Object.fromEntries(Object.entries(resources).reverse())};
  assert.deepEqual(unchanged(()=>send(reordered)),first);
  unchanged(()=>assert.throws(()=>send({...receipt,evidenceRefs:['changed']})));
  const evidence={folder:'f',owner:'o',definitions:'d',publication:'p',appointment:'a',outcomes:'out',intents:'i'};
  const review={...request,transferId,planDigest:job.planDigest,locationId:c.location,
   externalStopped:true,pending:0,matches:true,observed:resources,evidence};
  unchanged(()=>assert.throws(()=>transfer(db,p,c,'reconcile',{...review,evidence:{...evidence,apiKey:'example'}})));
  transfer(db,p,c,'reconcile',review);
  unchanged(()=>transfer(db,p,c,'reconcile',review));
  unchanged(()=>assert.throws(()=>transfer(db,p,c,'reconcile',{...review,evidence:{...evidence,folder:'changed'}})));
  unchanged(()=>assert.throws(()=>transfer(db,p,c,'reconcile',{...review,observed:{...resources,pageId:'other'}})));
  const accept=()=>transfer(db,p,c,'accept',{...request,transferId});
  const accepted=accept();
  assert.deepEqual(unchanged(accept),accepted);
  assert.deepEqual(unchanged(()=>send(reordered)),first);
  db.close();
 });
 it('requires fresh owner acceptance and a separate retry after a paused adoption expires',t=>{
  const {db,c,request}=fixture();
  t.after(()=>db.close());
  const {runId}=submit(db,c,p,request);
  const {job,fence}=lease(db,p);
  progress(db,p,{runId,fence,eventId:'saved',bindings:{fragment:'<section>Demo</section>'},
   kit:['A','B','C','D'].map(variant=>({variant})),final:'Built'});
  const {transferId}=transfer(db,p,c,'transfer',request);
  const resources={funnelFolderId:'folder',mediaFolderId:'media',workflowFolderId:'flows',funnelId:'funnel',
   stepId:'step',pageId:'page',agentId:'agent',workflowId:'workflow',url:'https://'+p.domain+job.answers.path};
  const identity={...request,transferId,runId,campaignId:c.id,companyId:c.company,locationId:c.location,
   workspaceId:c.workspace,planDigest:job.planDigest};
  const receipt={schema:'ad-to-text.return.v1',mode:'transfer',transferId,importId:'return',companyId:c.company,
   locationId:c.location,workspaceId:c.workspace,runId,campaignId:c.id,revision:c.revision,planDigest:job.planDigest,
   operations:[],outcomes:[],unresolved:[],evidenceRefs:[],resourceBindings:resources};
  transfer(db,p,c,'import',{...request,receipt});
  const review=()=>transfer(db,p,c,'reconcile',{...identity,externalStopped:true,pending:0,matches:true,observed:resources,
   evidence:{folder:'f',owner:'o',definitions:'d',publication:'p',appointment:'a',outcomes:'out',intents:'i'}});
  const accept=()=>transfer(db,p,c,'accept',identity);
  const retry=()=>command(db,p,{...identity,command:'retry'});
  const pause=()=>command(db,p,{...identity,command:'pause'});
  review();accept();retry();
  const old=lease(db,p);
  db.prepare("INSERT INTO ats_owner VALUES(?,?,?,?, 'native_ghl', ?)").run(c.location,'sample',c.id,'thread',Date.now());
  pause();
  assert.throws(retry); // revoked writer still occupies its lease
  let now=Date.now()+121000;
  t.mock.method(Date,'now',()=>now);
  assert.throws(retry,/paused/);
  now+=3600000;
  assert.throws(()=>command(db,{...p,permissionRevision:'new'},{...identity,command:'retry'}));
  retry(); // expired acceptance can reopen review only
  assert.equal(lease(db,p).job,null);
  assert.throws(accept,/fresh/);
  review();
  assert.throws(retry);
  assert.throws(()=>transfer(db,{...p,ownerSubject:'other'},c,'accept',identity));
  accept();accept();
  assert.equal(campaign(db,p,c.id).status,'Needs attention');
  assert.equal(lease(db,p).job,null);
  assert.throws(pause,/Reconcile/);
  assert.throws(()=>command(db,p,{...identity,command:'archive'}),/Reconcile/);
  retry();
  const fresh=lease(db,p);
  assert.equal(fresh.job.runId,runId);
  assert.equal(fresh.job.planDigest,job.planDigest);
  assert.equal(fresh.job.originalExpiry,job.expires);
  assert.equal(fresh.job.adoptionId,transferId);
  assert.notEqual(fresh.fence,old.fence);
  assert.throws(()=>progress(db,p,{runId,fence:old.fence,eventId:'obsolete'}));
  // A second owner pause must revoke this attempt too, even after lease expiry.
  db.exec('SAVEPOINT renewed');
  pause();
  now+=121000;
  assert.throws(retry,/paused/);
  assert.equal(lease(db,p).job,null);
  db.exec('ROLLBACK TO renewed; RELEASE renewed');
  now-=121000;
  const bindings={...resources,workflowDigest:'workflow-digest',pageContentDigest:'page-digest',skill44Receipt:'receipt'};
  reportRoutes(db,p,{pilot:false,contactDigest:digest('[]'),observed:now,routes:[
   {campaignId:c.id,prefix:c.prefix,number:job.number,revision:c.revision,expires:now+90000}]});
  const deploy=(operation:string)=>deployment(db,p,{runId,fence:fresh.fence,operation,mode:'mutate',key:operation,bindings});
  // A stale prepare for this same transfer must not authorize the refreshed adoption.
  db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(runId,'gate:'+transferId+':deployment-prepare',
   JSON.stringify({operationKey:'deployment-prepare',bindingDigest:bindingDigest(bindings)}),now-3600000);
  assert.throws(()=>deploy('deployment-open'),/Hold enrollment/);
  deploy('deployment-prepare');deploy('deployment-open');
  progress(db,p,{runId,fence:fresh.fence,eventId:'adopted',bindings:{...bindings,published:true},final:'Published'});
  assert.equal(campaign(db,p,c.id).live,runId);
  assert.ok(db.prepare("SELECT 1 FROM ats_events WHERE runId=? AND eventId='owner-paused'").get(runId));
  assert.ok(db.prepare("SELECT 1 FROM ats_owner WHERE campaign=? AND owner='human'").get(c.id));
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

describe('human ownership and handoff closure',()=>{
 it('lifts a permanent opt-out only when the receiver reports the customer opted back in',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db);
  const code=c.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
  const at=Date.now();
  const event={atMs:at,campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',conversationId:'thread',channel:'SMS',body:code,direction:'inbound',to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none',pilot:false,provider:'ghl'};
  assert.equal(incoming(db,p,{...event,messageId:'first'}).decision,'claimed');
  incoming(db,p,{...event,body:'STOP',messageId:'stop',optOut:true});
  const owner=()=>(db.prepare('SELECT owner FROM ats_owner').get() as {owner:string}|undefined)?.owner;
  assert.equal(owner(),'suppressed');
  assert.deepEqual(outcome(db,p,{campaignId:c.id,locationId:p.locationId,pilot:false,provider:'ghl',kind:'opted-in',confirmed:true,
   eventId:'opted-in:'+c.id+':start',objectId:'person',contactId:'person',conversationId:'thread',atMs:at+1}),{accepted:true});
  assert.notEqual(owner(),'suppressed');
  db.close();
 });
 // The receiver's block turns Do Not Disturb on, so the customer's next text always arrives with the flag.
 for(const [first,lifted] of [['a customer STOP',true],['a stop by a person',false],['a flag with nothing stored',false]] as const)
 it('after '+first+' and a flagged ordinary text, opted-in '+(lifted?'lifts':'keeps')+' the stop',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db), code=c.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
  const at=Date.now();
  const event={atMs:at,campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',conversationId:'thread',channel:'SMS',direction:'inbound',to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none',pilot:false,provider:'ghl'};
  assert.equal(incoming(db,p,{...event,messageId:'first',body:code}).decision,'claimed');
  const flagged={...event,replyPermitted:false,suppressed:true,optOut:true};
  if(first!=='a flag with nothing stored')incoming(db,p,{...flagged,messageId:'stop',body:'STOP'});
  if(first==='a stop by a person')db.prepare("UPDATE ats_stop_source SET source='person'").run();
  incoming(db,p,{...flagged,atMs:at+1,messageId:'later',body:'what time?'});
  assert.deepEqual(outcome(db,p,{campaignId:c.id,locationId:p.locationId,pilot:false,provider:'ghl',kind:'opted-in',confirmed:true,
   eventId:'opted-in:'+c.id,objectId:'person',contactId:'person',conversationId:'thread',atMs:at+2}),{accepted:true});
  assert.equal(db.prepare("SELECT count(*) FROM ats_owner WHERE owner='suppressed'").pluck().get(),lifted?0:1);
  db.close();
 });
 for(const [who,forget] of [['a person',false],['nobody known',true]] as const)
 it('never lets opted-in lift a stop made by '+who,()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db), code=c.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
  const at=Date.now();
  const event={atMs:at,campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',conversationId:'thread',channel:'SMS',direction:'inbound',to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none',pilot:false,provider:'ghl'};
  assert.equal(incoming(db,p,{...event,messageId:'first',body:code}).decision,'claimed');
  incoming(db,p,{...event,messageId:'stop',body:forget?'STOP':'hello',replyPermitted:false,suppressed:true,optOut:true});
  if(forget)db.prepare('DELETE FROM ats_stop_source').run(); // a database from before sources
  const owner=()=>(db.prepare('SELECT owner FROM ats_owner').get() as {owner:string}|undefined)?.owner;
  const start=(n:number)=>assert.deepEqual(outcome(db,p,{campaignId:c.id,locationId:p.locationId,pilot:false,provider:'ghl',kind:'opted-in',
   confirmed:true,eventId:'opted-in:'+c.id+':'+n,objectId:'person',contactId:'person',conversationId:'thread',atMs:at+n}),{accepted:true});
  start(1);
  assert.equal(owner(),'suppressed');
  db.prepare("UPDATE ats_owner SET owner='human-suppressed'").run();
  start(2);
  assert.equal(owner(),'human-suppressed');
  db.close();
 });
 it('persists observed human takeover across campaigns until a separate release, scoped to the contact',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db);
  const answers=JSON.parse(c.answers);
  const other=create(db,p,{...answers,path:answers.path+'-two'});
  submit(db,other,p,{revision:other.revision,approvals,capCents:0});
  const otherJob=publish(db,{},p,undefined,'-b');
  const code=c.prefix+'-A-6QX9T4K2MP';
  const otherCode=other.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
  register(db,p,{visitScope:otherJob.visitScope,origin:'https://page.example',code:otherCode});
  const base=Date.now();
  const event={atMs:base,campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',
   messageId:'one',conversationId:'thread',channel:'SMS',body:code,direction:'inbound',to:p.lines[0],
   replyPermitted:true,suppressed:false,optOut:false,owner:'none',pilot:false,provider:'ghl'};
  assert.equal(incoming(db,p,event).decision,'claimed');
  db.prepare("INSERT INTO ats_owner VALUES(?,?,?,?, 'native_ghl', ?)")
   .run(p.locationId,'someone-else',c.id,'other-thread',base);
  assert.equal(incoming(db,p,{...event,messageId:'takeover',owner:'human'},Date.now()+60000).decision,'record-only');
  assert.deepEqual(db.prepare('SELECT owner,campaign FROM ats_owner WHERE location=? AND contact=?')
   .get(p.locationId,'person'),{owner:'human',campaign:c.id});
  assert.deepEqual(db.prepare('SELECT owner FROM ats_owner WHERE location=? AND contact=?')
   .get(p.locationId,'someone-else'),{owner:'native_ghl'});
  assert.equal(incoming(db,p,{...event,campaignId:other.id,revision:other.revision,messageId:'two',
   body:otherCode,owner:'none'}).decision,'record-only');
  assert.equal(incoming(db,p,{...event,messageId:'three',owner:'none'}).decision,'record-only');
  assert.deepEqual(db.prepare('SELECT owner,campaign FROM ats_owner WHERE location=? AND contact=?')
   .get(p.locationId,'person'),{owner:'human',campaign:c.id});
  const release=outcome(db,p,{kind:'released',eventId:'release-one',objectId:'release-one',contactId:'person',
   conversationId:'thread',campaignId:c.id,locationId:p.locationId,provider:'ghl',confirmed:true,
   atMs:base+10,pilot:false,revision:c.revision});
  assert.equal(release.accepted,true);
  assert.equal(db.prepare('SELECT 1 FROM ats_owner WHERE location=? AND contact=?')
   .get(p.locationId,'person'),undefined);
 });

 it('resolves a shared-line code-free reply to the owned campaign while missing IDs fail closed',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  publish(db);
  db.prepare("INSERT INTO ats_owner VALUES(?,?,?,?, 'human', ?)")
   .run(p.locationId,'person',c.id,'thread',Date.now());
  reportRoutes(db,p,{pilot:p.pilotOnly,contactDigest:digest(JSON.stringify([...(p.pilotContactIds||[])].sort())),
   observed:Date.now()+5,routes:[
    {campaignId:c.id,prefix:c.prefix,number:p.lines[0],revision:c.revision,expires:Date.now()+90000},
    {campaignId:'other-campaign',prefix:'ZZZZ',number:p.lines[0],revision:1,expires:Date.now()+90000},
   ]});
  const route=resolveSignedInboundRoute(db,p,{to:p.lines[0],locationId:p.locationId,body:'hello there',
   contactId:'person',conversationId:'thread'},null,Date.now());
  assert.equal(route?.campaignId,c.id);
  for(const body of ['Is same-day pickup available?', 'Can you text-me the price?', 'Is this free-form?']){
   const reply={to:p.lines[0],locationId:p.locationId,body,contactId:'person',conversationId:'thread'};
   assert.equal(resolveSignedInboundRoute(db,p,reply,null,Date.now())?.campaignId,c.id);
  }
  for(const body of ['Priority Code: missing', 'XXXX-A-','ZZZZ-U-???']){
   const reply={to:p.lines[0],locationId:p.locationId,body,contactId:'person',conversationId:'thread'};
   assert.equal(resolveSignedInboundRoute(db,p,reply,null,Date.now()),null);
  }
  assert.equal(resolveSignedInboundRoute(db,p,{to:p.lines[0],locationId:p.locationId,body:'hello there'},
   null,Date.now()),null);
  assert.equal(resolveSignedInboundRoute(db,p,{to:p.lines[0],locationId:p.locationId,body:'hello there',
   contactId:'person',conversationId:'other'},null,Date.now()),null);
 });

 it('rejects handoff closure without matching state and blocks repeated close or reopen',()=>{
  const {db,c,request}=fixture();
  submit(db,c,p,request);
  const job=publish(db);
  const code=c.prefix+'-A-6QX9T4K2MP';
  register(db,p,{visitScope:job.visitScope,origin:'https://page.example',code});
  const base=Date.now();
  const event={atMs:base,campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',
   messageId:'one',conversationId:'thread',channel:'SMS',body:code,direction:'inbound',to:p.lines[0],
   replyPermitted:true,suppressed:false,optOut:false,owner:'none',pilot:false,provider:'ghl'};
  assert.equal(incoming(db,p,event).decision,'claimed');
  const out=(kind:string,eventId:string,atMs:number,extra:Record<string,unknown>={})=>outcome(db,p,{
   kind,eventId,objectId:'handoff-object',contactId:'person',conversationId:'thread',campaignId:c.id,
   locationId:p.locationId,provider:'ghl',confirmed:true,atMs,pilot:false,revision:c.revision,...extra});
  const record=(kind:string,atMs:number)=>recordHandoff(db,campaign(db,p,c.id),{
   kind,objectId:'handoff-object',contactId:'person',conversationId:'thread',campaignId:c.id,
   locationId:p.locationId,confirmed:true,atMs,pilot:false});
  assert.equal(out('handoff','h1',base+1).accepted,true);
  record('handoff',base+1);
  assert.equal(out('handoff-accepted','h2',base+2).accepted,true);
  record('handoff-accepted',base+2);
  assert.equal(out('handoff-resolved','h3',base+3).accepted,true);
  record('handoff-resolved',base+3);
  assert.deepEqual(out('handoff-accepted','h4',base+4),{accepted:false,review:true});
  assert.deepEqual(out('handoff-resolved','h5',base+5),{accepted:false,review:true});
  assert.deepEqual(out('handoff','h6',base+6),{accepted:false,review:true});
  assert.deepEqual(out('handoff-resolved','h7',base+4,{objectId:'different-object'}),
   {accepted:false,review:true});
  assert.deepEqual(out('handoff-resolved','h8',base+1),{accepted:false,review:true});
  assert.deepEqual(db.prepare("SELECT state FROM ats_handoff WHERE campaign=? AND id='handoff-object'")
   .get(c.id),{state:'resolved'});
  const release=outcome(db,p,{kind:'released',eventId:'release-two',objectId:'release-two',
   contactId:'person',conversationId:'thread',campaignId:c.id,locationId:p.locationId,provider:'ghl',
   confirmed:true,atMs:base+7,pilot:false,revision:c.revision});
  assert.equal(release.accepted,true);
  assert.equal(db.prepare('SELECT 1 FROM ats_owner WHERE location=? AND contact=?')
   .get(p.locationId,'person'),undefined);
 });
});

describe('Ad to Text booking and payment outcome state',()=>{
 it('records appointment outcomes for a record-only conversation and still reviews lifecycle events',()=>{
  const {db,c}=fixture();
  const at=Date.now()-1000;
  db.prepare(`INSERT INTO ats_message(location,provider,message,campaign,revision,contact,thread,code,variant,decision,atMs,observedAtMs,pilot,attribution)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p.locationId,'ghl','ro-1',c.id,c.revision,'person','thread',
   c.prefix+'-A-6QX9T4K2MP','A','record-only',at,at,0,'registered');
  const base={campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',
   conversationId:'thread',provider:'ghl',confirmed:true,pilot:false};
  assert.equal(outcome(db,p,{...base,atMs:at+1,eventId:'ro-pending',objectId:'ro-apt',kind:'appointment-pending'}).accepted,true);
  assert.equal(outcome(db,p,{...base,atMs:at+2,eventId:'ro-booked',objectId:'ro-apt',kind:'booked'}).accepted,true);
  const totals=results(db,c,new URLSearchParams()).totals;
  assert.equal(totals.pendingAppointments,0);
  assert.equal(totals.bookings,1);
  assert.deepEqual(outcome(db,p,{...base,atMs:at+3,eventId:'ro-handoff',objectId:'ro-handoff',kind:'handoff'}),
   {accepted:false,review:true});
  assert.equal((db.prepare("SELECT reason FROM ats_outcome_review WHERE event='ro-handoff'").get() as {reason:string}).reason,
   'unmatched-conversation');
 });
 it('uses event time before optional version for latest booking and payment state',()=>{
  const {db,c}=fixture();
  const at=Date.now()-2000;
  db.prepare(`INSERT INTO ats_message(location,provider,message,campaign,revision,contact,thread,code,variant,decision,atMs,observedAtMs,pilot,attribution)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p.locationId,'ghl','ordered-1',c.id,c.revision,'person','thread',
   c.prefix+'-A-6QX9T4K2MP','A','claimed',at,at,0,'registered');
  const base={campaignId:c.id,revision:c.revision,locationId:p.locationId,contactId:'person',
   conversationId:'thread',provider:'ghl',confirmed:true,pilot:false};
  assert.equal(outcome(db,p,{...base,atMs:at+10,eventId:'v-pending',objectId:'v-apt',
   kind:'appointment-pending',eventVersion:1}).accepted,true);
  assert.equal(outcome(db,p,{...base,atMs:at+20,eventId:'v-booked',objectId:'v-apt',
   kind:'booked',eventVersion:2}).accepted,true);
  assert.equal(outcome(db,p,{...base,atMs:at+30,eventId:'v-rescheduled',objectId:'v-apt',
   kind:'rescheduled'}).accepted,true);
  assert.equal(results(db,c,new URLSearchParams()).totals.rescheduled,1);
  assert.equal(outcome(db,p,{...base,atMs:at+40,eventId:'v-paid',objectId:'v-pay',
   kind:'paid',amount:10000,currency:'USD',eventVersion:1}).accepted,true);
  assert.equal(outcome(db,p,{...base,atMs:at+50,eventId:'v-partial',objectId:'v-refund',
   kind:'refunded',amount:4000,currency:'USD',relatedObjectId:'v-pay',eventVersion:5}).accepted,true);
  assert.equal(sellingStopped(db,p.locationId,'person',c.id,false),true);
  assert.equal(outcome(db,p,{...base,atMs:at+60,eventId:'v-full',objectId:'v-refund',
   kind:'refunded',amount:10000,currency:'USD',relatedObjectId:'v-pay'}).accepted,true);
  assert.equal(sellingStopped(db,p.locationId,'person',c.id,false),false);
 });
});

it('points a build with no pictures of its own to the upload, unless it has a paid limit',()=>{
 const need='under Use your own ad images (two tall 1080 × 1920, two square 1080 × 1080)';
 for(const file of ['src/components/ad-to-text/Fields.tsx','central/src/components/ad-to-text/Fields.tsx']){
  const screen=readFileSync(file,'utf8');
  assert.ok(screen.includes(need)&&screen.includes('<h3>Use your own ad images</h3>'),file);
  // The note names the paid box by its real label, so it appears in both places.
  assert.equal(screen.split('Approve paid creative generation up to the cap below').length,3,file);
 }
 for(const [paidGeneration,capCents,pointsToUpload] of [[false,0,true],[true,0,true],[true,500,false]] as const){
  const {db,c,request}=fixture();
  try{
   submit(db,c,p,{...request,approvals:{...request.approvals,paidGeneration},capCents});
   const {job,fence}=lease(db,p);
   progress(db,p,{runId:job.runId,fence,eventId:'no-pictures',stage:'creative',state:'blocked',final:'Needs attention'});
   const issue=String((db.prepare('SELECT issue FROM ats_run WHERE id=?').get(job.runId) as {issue:string}).issue);
   assert.equal(issue.includes(need),pointsToUpload,issue);
   assert.equal(campaign(db,p,c.id).status,'Needs attention');
  }finally{db.close();}
 }
});
