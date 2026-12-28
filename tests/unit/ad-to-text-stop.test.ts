import './_isolated-db';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {reportRoutes} from '../../src/lib/ad-to-text/receiver';
import {campaign,create,setup,digest,type Profile} from '../../src/lib/ad-to-text/store';
import {command,lease,list,progress,submit} from '../../src/lib/ad-to-text/jobs';
import {incoming,register} from '../../src/lib/ad-to-text/events';
import {deployment} from '../../src/lib/ad-to-text/deployment';

const p:Profile={conversationResponder:'native_ghl',enabled:true,permissionRevision:'first',pilotOnly:false,tenantId:'sample-tenant',
 commandOrigin:'https://private.example',companyId:'example',ownerSubject:'owner',ownerContact:'owner',workspaceId:'default',
 locationId:'demo',installationId:'local',domain:'page.example',lines:['+12025550123'],calendars:[],
 companyName:'Example',locationName:'Demo',guideBase:'',publicBase:'https://visits.example/api/ad-to-text'} as Profile;
const approvals={plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false};
const STOPPED=/Replies from Ad to Text are stopped\. In HighLevel the automation and the conversation bot may still be on/;

function published(){
 const db=setup(new Database(':memory:'));
 const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
  nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
  draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
 submit(db,c,p,{revision:c.revision,approvals,capCents:0});
 const {job,fence}=lease(db,p,{namePolicyVersion:'2'});
 reportRoutes(db,p,{pilot:false,contactDigest:digest('[]'),observed:Date.now(),routes:[
  {campaignId:job.campaignId,prefix:job.prefix,number:job.number,revision:job.revision,expires:Date.now()+90000}]});
 const bindings={funnelId:'funnel',funnelFolderId:'folder',stepId:'step',pageId:'page',workflowId:'workflow',agentId:'agent',
  workflowDigest:'workflow-digest',pageContentDigest:'page-digest',skill44Receipt:'receipt',url:'https://'+p.domain+job.answers.path};
 for(const operation of ['deployment-prepare','deployment-open'])
  deployment(db,p,{runId:job.runId,fence,operation,mode:'mutate',key:operation,bindings});
 progress(db,p,{runId:job.runId,fence,eventId:'publish',bindings:{...bindings,published:true},final:'Published'});
 // A contact the campaign has already assigned to the bot.
 let messages=0;
 const code=job.prefix+'-A-6QX9T4K2MP';
 register(db,p,{visitScope:job.visitScope,origin:'https://'+p.domain,code});
 const text=(at=Date.now())=>{
  return incoming(db,p,{campaignId:c.id,revision:job.revision,locationId:p.locationId,contactId:'person',conversationId:'thread',
   provider:'ghl',pilot:false,atMs:at,messageId:'message-'+(++messages),channel:'SMS',direction:'inbound',body:code,
   to:p.lines[0],replyPermitted:true,suppressed:false,optOut:false,owner:'none'}).decision;
 };
 assert.equal(text(),'claimed');
 const revision=()=>campaign(db,p,c.id).revision;
 const pause=(profile=p,seen=revision())=>command(db,profile,{campaignId:c.id,command:'pause',revision:seen});
 const stopped=()=>{
  assert.equal(campaign(db,p,c.id).live,null);
  assert.deepEqual(db.prepare('SELECT DISTINCT owner FROM ats_owner').all(),[{owner:'human'}]);
  assert.notEqual(text(),'claimed');
 };
 const card=(profile=p)=>list(db,profile,c.id,'csrf');
 return {db,c,pause,stopped,card,revision};
}

describe('Ad to Text owner stop',()=>{
 it('stops on one click from a page that is out of date',()=>{
  const {db,pause,stopped,card,revision}=published();
  try{
   pause(p,revision()-1);
   stopped();
   assert.equal(card().run?.status,'Building');
   assert.match(card().run?.issue||'',STOPPED);
  }finally{db.close();}
 });
 it('stops and says so when HighLevel cannot be asked to pause',()=>{
  const {db,c,pause,stopped,card,revision}=published();
  const changed={...p,permissionRevision:'second'};
  try{
   pause(changed);
   stopped();
   assert.equal(card(changed).draft.status,'Needs attention');
   assert.match(card(changed).run?.issue||'',STOPPED);
   assert.match(card(changed).run?.issue||'',/fresh account review/);
   assert.equal(lease(db,p,{namePolicyVersion:'2'}).job,null);
   assert.throws(()=>command(db,p,{campaignId:c.id,command:'retry',revision:revision()}),{status:409});
  }finally{db.close();}
 });
 it('keeps saying what may be on until HighLevel confirms the hold',()=>{
  const {db,c,pause,stopped,card,revision}=published();
  try{
   pause();
   const failed=lease(db,p,{namePolicyVersion:'2'});
   progress(db,p,{runId:failed.job.runId,fence:failed.fence,eventId:'failed',final:'Needs attention'});
   stopped();
   assert.match(card().run?.issue||'',STOPPED);
   command(db,p,{campaignId:c.id,command:'retry',revision:revision()});
   const held=lease(db,p,{namePolicyVersion:'2'});
   const refs={runId:held.job.runId,fence:held.fence,bindings:{...held.job.bindings,published:false}};
   deployment(db,p,{...refs,operation:'deployment-hold',mode:'mutate',key:'hold'});
   progress(db,p,{...refs,eventId:'held',final:'Paused'});
   assert.equal(card().run?.status,'Paused');
   assert.equal(card().run?.issue,null);
   // Nothing is on any more, so an old page is refused as before.
   assert.throws(()=>pause(p,revision()-1),{status:409});
   assert.equal(card().draft.status,'Paused');
  }finally{db.close();}
 });
});
