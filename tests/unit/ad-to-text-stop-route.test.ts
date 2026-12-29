import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {POST} from '../../src/app/api/ad-to-text/[...path]/route';
import {getDb} from '../../src/lib/db';
import {setup,create,digest} from '../../src/lib/ad-to-text/store';
import {command,lease,submit} from '../../src/lib/ad-to-text/jobs';

// The signed session read the owner's screen uses, against an isolated DB.
const HOST='stop-route.test.example';
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const p:any={enabled:true,pilotOnly:false,conversationResponder:'native_ghl',tenantId:'tenant-stop',companyId:'company-stop',
 workspaceId:'workspace-stop',locationId:'location-stop',installationId:'install-stop',ownerSubject:'owner@client.test',
 ownerChatId:'1000001',ownerContact:'owner',permissionRevision:'first',companyName:'Example',locationName:'Demo',
 commandOrigin:'https://'+HOST,publicBase:'https://visits.example/api/ad-to-text',domain:'page.example',
 lines:['+12025550123'],calendars:[],guideBase:'/api/ad-to-text/guides'};
const scope={origin:p.commandOrigin,installationId:p.installationId,tenantId:p.tenantId,companyId:p.companyId,
 locationId:p.locationId,workspaceId:p.workspaceId,permissionRevision:p.permissionRevision};
const keys=Object.fromEntries(['PORTAL','WRITER','EVENT','HISTORY','VISIT','REVIEW','DISPATCH','LAUNCH'].map(r=>[r,sha('key:'+r)]));

test('the draft-approval hint never covers the stop notice',async()=>{
 const locations=JSON.stringify([p]),services=JSON.stringify([{scope,keys}]),{publicKey,privateKey}=generateKeyPairSync('ed25519');
 const release=JSON.stringify({schema:'ats.release.v1',channel:'production',centralOrigin:'https://central.stop.test',
  profileHash:sha(locations),serviceHash:sha(services),ccRevision:'a'.repeat(40),onboardingRevision:'b'.repeat(40),
  recordHash:'c'.repeat(64),guideHash:'d'.repeat(64)});
 Object.assign(process.env,{AD_TO_TEXT_ENABLED:'1',AD_TO_TEXT_LOCATIONS:locations,AD_TO_TEXT_SERVICE_KEYS:services,
  AD_TO_TEXT_RELEASE:release,AD_TO_TEXT_RELEASE_SIGNATURE:sign(null,Buffer.from(release),privateKey).toString('base64'),
  AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}).toString(),
  AD_TO_TEXT_CENTRAL_ORIGIN:'https://central.stop.test',AD_TO_TEXT_CC_REVISION:'a'.repeat(40),
  AD_TO_TEXT_ONBOARDING_REVISION:'b'.repeat(40),MC_INSTALLATION_ID:p.installationId,
  MC_TENANT_REGISTRY_JSON:JSON.stringify({[HOST]:{tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,
   kind:'self',subjects:[p.ownerSubject]}})});
 const db=setup(getDb());
 db.prepare('INSERT OR IGNORE INTO companies (id,name,slug) VALUES (?,?,?)').run(p.companyId,p.companyName,p.companyId);
 db.prepare('INSERT OR IGNORE INTO workspaces (id,name,slug,company_id) VALUES (?,?,?,?)').run(p.workspaceId,'Marketing',p.workspaceId,p.companyId);
 const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
  nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
  draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
 submit(db,c,p,{revision:c.revision,capCents:0,approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
 const {job}=lease(db,p,{namePolicyVersion:'2'});
 // The installer is waiting for the owner to approve its workflow draft.
 const hash=digest('intent');
 db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(job.runId,'workflow-request',JSON.stringify({id:'request',hash}),Date.now());
 db.prepare(`INSERT INTO approval_requests(request_id,tenant_id,kind,location_id,action,object_key,plan_sha256,title,summary,requested_by,expires_at,created_at)
  VALUES('request',?,'automation_write',?,'workflow-create','demo',?,'Draft','Draft','installer',?,?)`)
  .run(p.tenantId,p.locationId,hash,new Date(Date.now()+3600000).toISOString(),new Date().toISOString());
 const grant='stop-grant';
 db.exec('CREATE TABLE IF NOT EXISTS ats_portal_grant (id TEXT PRIMARY KEY, release TEXT NOT NULL, expires INTEGER NOT NULL)');
 db.prepare('INSERT INTO ats_portal_grant VALUES (?,?,?)').run(sha(grant),sha(release),Date.now()+600000);
 const issue=async()=>{
  const raw=JSON.stringify({grant,method:'GET',path:'session',query:'campaignId='+c.id,contentType:'',payload:'',
   serviceScope:scope,requestNonce:randomBytes(16).toString('hex')});
  const stamp=String(Math.floor(Date.now()/1000)),url=new URL('https://'+HOST+'/api/ad-to-text/portal');
  const headers=new Headers({host:HOST,'content-type':'application/json','x-ats-time':stamp,
   'x-ats-signature':createHmac('sha256',keys.PORTAL).update(['ats.v2','portal',stamp,raw].join('\n')).digest('hex')});
  const res=await POST({method:'POST',url:url.href,nextUrl:url,headers,cookies:{get:()=>undefined},
   body:new Request(url.href,{method:'POST',body:raw}).body} as any,{params:Promise.resolve({path:['portal']})});
  const data=await res.json() as any;
  assert.equal(res.status,200,JSON.stringify(data));
  return String(data.run?.issue);
 };
 // The box writer's status check goes through the signed notices action.
 const raw=JSON.stringify({automations:true,serviceScope:scope,requestNonce:randomBytes(16).toString('hex')});
 const stamp=String(Math.floor(Date.now()/1000)),url=new URL('https://'+HOST+'/api/ad-to-text/notices');
 const polled=await POST({method:'POST',url:url.href,nextUrl:url,cookies:{get:()=>undefined},
  headers:new Headers({host:HOST,'content-type':'application/json','x-ats-time':stamp,
   'x-ats-signature':createHmac('sha256',keys.WRITER).update(['ats.v2','notices',stamp,raw].join('\n')).digest('hex')}),
  body:new Request(url.href,{method:'POST',body:raw}).body} as any,{params:Promise.resolve({path:['notices']})});
 assert.deepEqual(await polled.json(),{ok:true,automations:[]});
 assert.match(await issue(),/Review the draft in Command Center Approvals/);
 command(db,p,{campaignId:c.id,command:'pause',revision:c.revision});
 assert.match(await issue(),/Replies from Ad to Text are stopped/);
});
