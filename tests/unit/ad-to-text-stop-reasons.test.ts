import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,createHmac,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {POST} from '../../src/app/api/ad-to-text/[...path]/route';
import {getDb} from '../../src/lib/db';
import {setup,create,digest} from '../../src/lib/ad-to-text/store';
import {submit} from '../../src/lib/ad-to-text/jobs';

// A stopped build tells the owner what to click. Both halves go through the signed route: the
// worker's claim and final report, and the owner's screen read.
const HOST='stop-reason.test.example';
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const p:any={enabled:true,pilotOnly:false,conversationResponder:'native_ghl',tenantId:'tenant-why',companyId:'company-why',
 workspaceId:'workspace-why',locationId:'location-why',installationId:'install-why',ownerSubject:'owner@client.test',
 ownerChatId:'1000001',ownerContact:'owner',permissionRevision:'first',companyName:'Example',locationName:'Demo',
 commandOrigin:'https://'+HOST,publicBase:'https://visits.example/api/ad-to-text',domain:'page.example',
 lines:['+12025550123'],calendars:[],guideBase:'/api/ad-to-text/guides'};
const scope={origin:p.commandOrigin,installationId:p.installationId,tenantId:p.tenantId,companyId:p.companyId,
 locationId:p.locationId,workspaceId:p.workspaceId,permissionRevision:p.permissionRevision};
const keys=Object.fromEntries(['PORTAL','WRITER','EVENT','HISTORY','VISIT','REVIEW','DISPATCH','LAUNCH'].map(r=>[r,sha('key:'+r)]));
const GENERIC=/^The \w+ step stopped\. Your saved work is safe\. Ask your assistant to review it\./;
const SENTENCES:Record<string,RegExp>={
 'page-approval-needed':/^Approve “Publish your Ad to Text landing page”.*ask your assistant to confirm your approval, then press Retry build within 60 minutes\.$/,
 'automation-publish-needed':/^In Convert and Flow, turn on the automation’s Publish switch, then press Retry build\.$/,
 'page-publish-needed':/^In Convert and Flow, press Publish in the landing page editor.*do not press Publish twice\.$/,
 'guard-key-needed':/safety check step.*Bearer Token.*press Retry build\.$/,
 'older-draft-edit-needed':/^Press Edit campaign and submit again/,
 'creative-pictures-needed':/^Press Edit campaign.*four pictures.*Build & Publish/,
 'creative-approval-needed':/^Ask your assistant to finish adding your approved pictures, then press Retry build/,
};

type Report=Record<string,unknown>;
function box(){
 const locations=JSON.stringify([p]),services=JSON.stringify([{scope,keys}]),{publicKey,privateKey}=generateKeyPairSync('ed25519');
 const release=JSON.stringify({schema:'ats.release.v1',channel:'production',centralOrigin:'https://central.why.test',
  profileHash:sha(locations),serviceHash:sha(services),ccRevision:'a'.repeat(40),onboardingRevision:'b'.repeat(40),
  recordHash:'c'.repeat(64),guideHash:'d'.repeat(64)});
 Object.assign(process.env,{AD_TO_TEXT_ENABLED:'1',AD_TO_TEXT_LOCATIONS:locations,AD_TO_TEXT_SERVICE_KEYS:services,
  AD_TO_TEXT_RELEASE:release,AD_TO_TEXT_RELEASE_SIGNATURE:sign(null,Buffer.from(release),privateKey).toString('base64'),
  AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}).toString(),
  AD_TO_TEXT_CENTRAL_ORIGIN:'https://central.why.test',AD_TO_TEXT_CC_REVISION:'a'.repeat(40),
  AD_TO_TEXT_ONBOARDING_REVISION:'b'.repeat(40),MC_INSTALLATION_ID:p.installationId,
  MC_TENANT_REGISTRY_JSON:JSON.stringify({[HOST]:{tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,
   kind:'self',subjects:[p.ownerSubject]}})});
 const db=setup(getDb());
 db.prepare('INSERT OR IGNORE INTO companies (id,name,slug) VALUES (?,?,?)').run(p.companyId,p.companyName,p.companyId);
 db.prepare('INSERT OR IGNORE INTO workspaces (id,name,slug,company_id) VALUES (?,?,?,?)').run(p.workspaceId,'Marketing',p.workspaceId,p.companyId);
 const grant='why-grant';
 db.exec('CREATE TABLE IF NOT EXISTS ats_portal_grant (id TEXT PRIMARY KEY, release TEXT NOT NULL, expires INTEGER NOT NULL)');
 db.prepare('INSERT OR REPLACE INTO ats_portal_grant VALUES (?,?,?)').run(sha(grant),sha(release),Date.now()+600000);
 const call=async(action:string,role:string,body:Report,signed:string)=>{
  const raw=JSON.stringify(body),stamp=String(Math.floor(Date.now()/1000)),url=new URL('https://'+HOST+'/api/ad-to-text/'+action);
  const headers=new Headers({host:HOST,'content-type':'application/json','x-ats-time':stamp,
   'x-ats-signature':createHmac('sha256',keys[role]).update(['ats.v2',signed,stamp,raw].join('\n')).digest('hex')});
  const res=await POST({method:'POST',url:url.href,nextUrl:url,headers,cookies:{get:()=>undefined},
   body:new Request(url.href,{method:'POST',body:raw}).body} as any,{params:Promise.resolve({path:[action]})});
  const data=await res.json() as any;
  assert.equal(res.status,200,JSON.stringify(data));
  return data;
 };
 const writer=(action:string,data:Report)=>call(action,'WRITER',{...data,requestNonce:randomBytes(16).toString('hex'),serviceScope:scope},action);
 // A new campaign, leased by the worker and ended with its final report; returns the owner's red line.
 const stopped=async(report:Report,{approvalPending=false}={})=>{
  const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
   nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
   draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
  submit(db,c,p,{revision:c.revision,capCents:0,approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
  const {job,fence}=await writer('claim',{contract:'ad-to-text.v1',locationId:p.locationId,namePolicyVersion:'2'});
  if(approvalPending){
   const id='request-'+job.runId,hash=digest(id);
   db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(job.runId,'workflow-request',JSON.stringify({id,hash}),Date.now());
   db.prepare(`INSERT INTO approval_requests(request_id,tenant_id,kind,location_id,action,object_key,plan_sha256,title,summary,requested_by,expires_at,created_at)
    VALUES(?,?,'automation_write',?,'workflow-create',?,?,'Draft','Draft','installer',?,?)`)
    .run(id,p.tenantId,p.locationId,id,hash,new Date(Date.now()+3600000).toISOString(),new Date().toISOString());
  }
  await writer('progress',{...report,runId:job.runId,fence,eventId:randomBytes(8).toString('hex')});
  const grantRead={grant,method:'GET',path:'session',query:'campaignId='+c.id,contentType:'',payload:'',
   serviceScope:scope,requestNonce:randomBytes(16).toString('hex')};
  const data=await call('portal','PORTAL',grantRead,'portal');
  assert.equal(data.run.status,'Needs attention');
  return String(data.run.issue);
 };
 return {stopped};
}
const blocked=(extra:Report={},stage='workflow'):Report=>({stage,state:'blocked',final:'Needs attention',...extra});

// The other half: the onboarding checkout's real stops, run through its real worker. The fixed copy
// below is what that printed; it stands in only where no checkout sits beside this one.
function workerReports():Report[]{
 const root=process.env.AD_TO_TEXT_ONBOARDING_ROOT||path.resolve('..','openclaw-onboarding');
 const skill=path.join(root,'87-ad-to-text-system');
 if(!existsSync(path.join(skill,'crm/tests/test_stop_codes.py')))
  return ['page-approval-needed','automation-publish-needed','page-publish-needed'].map(reason=>blocked({reason}));
 const out=execFileSync('python3',['-B','-m','crm.tests.test_stop_codes'],{cwd:skill,encoding:'utf8',timeout:60000});
 return JSON.parse(out.trim().split('\n').pop()!);
}

test('a Command Center with or without the list accepts the worker\'s report with a reason',async()=>{
 const issue=await box().stopped(blocked({reason:'page-approval-needed'}));
 assert.ok(issue.length>0);
});
test('the three stops of the onboarding worker are told apart on the screen',async()=>{
 const {stopped}=box(),issues=[];
 for(const report of workerReports())issues.push(await stopped(report));
 assert.equal(issues.length,3);
 ['page-approval-needed','automation-publish-needed','page-publish-needed'].forEach((code,i)=>assert.match(issues[i],SENTENCES[code]));
});
test('every listed code shows its own sentence, never the worker\'s words',async()=>{
 const {stopped}=box();
 for(const [code,sentence] of Object.entries(SENTENCES)){
  const issue=await stopped(blocked({reason:code,detail:'Error: provider text'}));
  assert.match(issue,sentence,code);
 }
});
test('an unknown, oversized or odd code shows the generic line',async()=>{
 const {stopped}=box();
 for(const reason of ['nope-needed','page-approval-needed '.repeat(2000),'constructor','__proto__',
  'sk-live-123456789012 +1 202 555 0123',['page-approval-needed'],{a:1},7])
  assert.match(await stopped(blocked({reason})),GENERIC,JSON.stringify(reason).slice(0,60));
 // An unknown code at the picture step must not guess "Edit": the worker may mean approved pictures.
 assert.match(await stopped(blocked({reason:'nope-needed'},'creative')),GENERIC);
 // A worker that sends no code keeps today's picture text.
 assert.match(await stopped(blocked({},'creative')),/no pictures of your own/);
});
test('approved pictures are never told to edit, an older draft is never told to retry',async()=>{
 const {stopped}=box();
 assert.doesNotMatch(await stopped(blocked({reason:'creative-approval-needed'},'creative')),/Edit/);
 // The draft approval is still pending, and its hint says Retry: the named stop wins.
 const older=await stopped(blocked({reason:'older-draft-edit-needed'}),{approvalPending:true});
 assert.match(older,SENTENCES['older-draft-edit-needed']);
 assert.doesNotMatch(older,/Retry/);
 assert.match(await stopped(blocked(),{approvalPending:true}),/Review the draft in Command Center Approvals/);
});
test('the codes are short fixed words',()=>{
 for(const code of Object.keys(SENTENCES)){
  assert.match(code,/^[a-z]+(-[a-z]+){1,4}$/);
  assert.ok(code.length<=40);
 }
 const listed=readFileSync('src/lib/ad-to-text/jobs.ts','utf8').split('STOP_SENTENCES:Record<string,string>={')[1].split('\n};')[0];
 assert.deepEqual([...listed.matchAll(/^ '([^']+)':/gm)].map(m=>m[1]),Object.keys(SENTENCES));
});
test('Pause is offered in Built while an earlier revision can still be live, on both screens',()=>{
 for(const dir of ['src','central/src'])
  assert.ok(readFileSync(dir+'/components/ad-to-text/Campaign.tsx','utf8')
   .includes("session.liveRevision || session.contactsHeld ? ['pause' as const] : []"),dir);
});
