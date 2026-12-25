import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { setup, create, campaign, run, digest, Issue, type Profile } from '../../src/lib/ad-to-text/store';
import { submit, stageSubmission, abandonStaging, jobAuthorized, lease } from '../../src/lib/ad-to-text/jobs';
import { verifyStagingAuthorization, requireStagingOwner, stagingAuthFields } from '../../src/lib/ad-to-text/staging';
import { signTenantGrant, TENANT_SESSION_COOKIE } from '../../src/lib/auth/tenant-context';
import { signCsrfToken, CSRF_COOKIE_NAME } from '../../src/lib/csrf-protection';
import { ownerSubjectForChatId } from '../../src/lib/auth/owner-login';

const CAMPAIGN='ec6c5849-a320-4f8e-b23d-5a5e6b7c1575';
const HOST='stage.test.example';
const OWNER_CHAT='5252140759';
const OWNER_SUBJECT=ownerSubjectForChatId(OWNER_CHAT);
const SIGNING='a'.repeat(64);
const CAND_SHA='3f5ea5f4b40d9cacdfaa1ab9ad4111cd0352f6046a4dddd53249e6206f123cd6';
const CAND_REF='review-20261225T1100';
const FRAGMENT='<div class="ats-frame">staging fixture fragment 464U</div>';
const answers={domain:'blackceo.us',path:'/text-464u-pilot-01d941dda4',line:'+12026174181',reentry:'pilot-every-message',timeZone:'America/New_York',offer:'Try the Skill 87 text walkthrough',audience:'BlackCEO LLC private test contact only',facts:'See how a Priority Code starts a conversation.\nReview the text on your phone before sending.\nNo purchase or booking.',goal:'guide',price:'Free private test. No sale.',nextStep:'Explain how the Priority Code matched this walkthrough, then wait for a question. Stay in this text thread. Do not send links, sell, book or contact anyone else.',destination:'https://blackceo.us/text-464u-pilot-01d941dda4',draft:'Hi Trevor, how does the Priority Code work?',reply:'The Priority Code tells us which page you came from so we can answer your question here. This is the private BlackCEO walkthrough. What would you like to try next?',voice:'Warm and friendly',objection:'Gentle',style:'2',owner:'Trevor Otts',backupOwner:'Trevor Otts',founder:'Trevor Otts'};
const p:Profile={enabled:true,pilotOnly:true,pilotEveryMessage:true,pilotContactIds:['jdAS6045CpZtnB5zhwi0'],tenantId:'blackceo-fecbb3a167ef428baaf9108fcd4cc203',companyId:'blackceo',workspaceId:'marketing',locationId:'Mct54Bwi1KlNouGXQcDX',installationId:'f7b75387-8d6a-47a7-ad02-e4a055bd394a',companyName:'BlackCEO LLC',locationName:'BlackCEO LLC',ownerSubject:'trevor@blackceo.com',ownerChatId:OWNER_CHAT,domain:'blackceo.us',lines:['+12026174181'],calendars:[],guideBase:'',publicBase:'https://blackceo-adtext-visits.zerohumanworkforce.com/api/ad-to-text',commandOrigin:'https://blackceo-adtext.zerohumanworkforce.com',permissionRevision:'managed-2133caf27a5a069ce60bced19fb6947a3fda57b598af0d450a8da2985078e2c2'};
const BODY={campaignId:CAMPAIGN,revision:3,approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false,suppliedArt:false},capCents:0};
function fresh(now=Date.now()){ const db=setup(new Database(':memory:')); const c0=create(db,p,answers); db.prepare('UPDATE ats_campaign SET id=?,prefix=?,revision=3,step=10 WHERE id=?').run(CAMPAIGN,'464U',c0.id); const c=campaign(db,p,CAMPAIGN); Object.assign(process.env,{AD_TO_TEXT_STAGING_SIGNING_SECRET:SIGNING,AD_TO_TEXT_STAGING_CANDIDATE_REF:CAND_REF,AD_TO_TEXT_STAGING_CANDIDATE_SHA256:CAND_SHA,AD_TO_TEXT_STAGING_CANDIDATE_EXPIRES_AT:String(Math.floor(now/1000)+3600)}); return {db,now}; }
const owner={subject:OWNER_SUBJECT};
test('staging freezes rev3 and leaves no run/visit/lease; submit consumes same ids once',async()=>{
 const now=1798216000000; const {db}=fresh(now);
 const out=await stageSubmission(db,p,campaign(db,p,CAMPAIGN),BODY,owner,FRAGMENT,now);
 assert.equal(out.created,true); assert.equal(out.stage.state,'staged');
 assert.equal(out.stage.campaignId,CAMPAIGN); assert.equal(out.stage.revision,3); assert.equal(out.stage.fragmentDigest,digest(JSON.stringify(FRAGMENT)));
 const row:any=db.prepare('SELECT * FROM ats_stage WHERE campaign=? AND revision=?').get(CAMPAIGN,3);
 assert.equal(row.planDigest,JSON.parse(row.job).planDigest); assert.equal(row.reservedRunId.length,36); assert.equal(row.visitScope.length,48);
 assert.equal((db.prepare('SELECT count(*) c FROM ats_run').get() as any).c,0); assert.equal((db.prepare('SELECT count(*) c FROM ats_visit').get() as any).c,0);
 assert.equal((db.prepare('SELECT status,revision,runId,live FROM ats_campaign WHERE id=?').get(CAMPAIGN) as any).status,'Draft');
 assert.equal(lease(db,p).job,null);
 const fields=stagingAuthFields(row); assert.equal(verifyStagingAuthorization(fields,row.stagingAuthorizationRef,row.stagingAuthorizationSignature),true);
 const tampered={...fields,planDigest:'0'.repeat(64)}; assert.equal(verifyStagingAuthorization(tampered,row.stagingAuthorizationRef,row.stagingAuthorizationSignature),false);
 const again=await stageSubmission(db,p,campaign(db,p,CAMPAIGN),BODY,owner,FRAGMENT,now); assert.equal(again.created,false); assert.equal(again.stage.stagingId,out.stage.stagingId);
 assert.equal((db.prepare('SELECT count(*) c FROM ats_stage').get() as any).c,1);
 // simulate the real post-activation submit path (route gates are tested by route review): same stage consumed once
 const res:any=submit(db,campaign(db,p,CAMPAIGN),p,BODY); assert.equal(res.runId,row.reservedRunId);
 const c2=campaign(db,p,CAMPAIGN), r2=run(db,res.runId)!; assert.equal(c2.status,'Building'); assert.equal(c2.revision,3); assert.equal(c2.runId,row.reservedRunId);
 assert.equal(jobAuthorized(p,c2,r2),true); assert.equal(JSON.parse(r2.job).visitScope,row.visitScope); assert.equal(JSON.parse(r2.job).planDigest,row.planDigest);
 assert.equal((db.prepare('SELECT count(*) c FROM ats_run').get() as any).c,1);
 const res2:any=submit(db,campaign(db,p,CAMPAIGN),p,BODY); assert.equal(res2.runId,res.runId); assert.equal((db.prepare('SELECT count(*) c FROM ats_run').get() as any).c,1);
 assert.equal((db.prepare('SELECT state,consumedRun FROM ats_stage WHERE campaign=? AND revision=?').get(CAMPAIGN,3) as any).state,'consumed');
});
test('staging is revision-bound, candidate-bound and fail-closed without silent fallback',async()=>{
 const now=1798216000000; const {db}=fresh(now); const c=campaign(db,p,CAMPAIGN);
 await assert.rejects(()=>stageSubmission(db,p,c,{...BODY,revision:2},owner,FRAGMENT,now),(e:any)=>e.status===409);
 const out=await stageSubmission(db,p,c,BODY,owner,FRAGMENT,now);
 assert.equal(out.stage.candidatePointerRef,CAND_REF); assert.equal(out.stage.candidateGrantSha256,CAND_SHA);
 Object.assign(process.env,{AD_TO_TEXT_STAGING_CANDIDATE_REF:'review-20261225T1200'});
 await assert.rejects(async()=>submit(db,campaign(db,p,CAMPAIGN),p,BODY),(e:any)=>e.status===409);
 assert.equal((db.prepare('SELECT count(*) c FROM ats_run').get() as any).c,0);
 assert.equal((db.prepare('SELECT status FROM ats_campaign WHERE id=?').get(CAMPAIGN) as any).status,'Draft');
});
test('tampered staged authorization fails closed and never creates a run; abandon is reversible',async()=>{
 const now=1798216000000; const {db}=fresh(now); const c=campaign(db,p,CAMPAIGN);
 const out=await stageSubmission(db,p,c,BODY,owner,FRAGMENT,now);
 const oldSig:any=db.prepare('SELECT stagingAuthorizationSignature FROM ats_stage WHERE campaign=? AND revision=3').get(CAMPAIGN); const tamperedSig=oldSig.stagingAuthorizationSignature.slice(0,-1)+(oldSig.stagingAuthorizationSignature.endsWith('0')?'1':'0'); db.prepare('UPDATE ats_stage SET stagingAuthorizationSignature=? WHERE campaign=? AND revision=3').run(tamperedSig,CAMPAIGN);
 await assert.rejects(async()=>submit(db,campaign(db,p,CAMPAIGN),p,BODY),(e:any)=>e.status===409);
 assert.equal((db.prepare('SELECT count(*) c FROM ats_run').get() as any).c,0);
 // abandon removes the stage (reversible); a fresh stage is allowed
 const ab=abandonStaging(db,p,campaign(db,p,CAMPAIGN),{revision:3},owner); assert.equal(ab.abandoned,true); assert.equal(ab.state,'abandoned');
 const abRow:any=db.prepare('SELECT state,abandonedAt,abandonedBy FROM ats_stage WHERE stagingId=?').get(out.stage.stagingId); assert.equal(abRow.state,'abandoned'); assert.equal(abRow.abandonedBy,OWNER_SUBJECT); assert.ok(Number.isInteger(abRow.abandonedAt));
 assert.equal((db.prepare('SELECT count(*) c FROM ats_stage').get() as any).c,1);
 const out2=await stageSubmission(db,p,campaign(db,p,CAMPAIGN),BODY,owner,FRAGMENT,now); assert.equal(out2.created,true); assert.notEqual(out2.stage.stagingId,out.stage.stagingId);
});
test('strict owner-session auth: valid session accepted; session-less, bearer, wrong csrf/origin rejected',async()=>{
 const now=1798216000000; const {db}=fresh(now);
 process.env.CC_PUBLIC_URL='https://'+HOST; process.env.MC_INSTALLATION_ID=p.installationId; process.env.MC_COMPANY_ID=p.companyId; process.env.MC_TENANT_REGISTRY_JSON=JSON.stringify({[HOST]:{tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,kind:'self'}}); process.env.MC_INTERVIEW_COOKIE_SECRET='b'.repeat(64); process.env.MC_CSRF_COOKIE_SECRET='c'.repeat(64);
 const token=await signTenantGrant({purpose:'session',tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,host:HOST,subject:OWNER_SUBJECT,exp:Math.floor(now/1000)+3600,nonce:'n1'});
 const csrf=(await signCsrfToken()).value;
 const req:any={headers:new Headers({host:HOST,origin:'https://'+HOST,'sec-fetch-site':'same-origin',cookie:`${TENANT_SESSION_COOKIE}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`}),cookies:{get:(n:string)=>n===CSRF_COOKIE_NAME?{value:csrf}:undefined}};
 assert.equal((await requireStagingOwner(req,p)).subject,OWNER_SUBJECT);
 const noSession:any={...req,headers:new Headers({host:HOST,origin:'https://'+HOST,'sec-fetch-site':'same-origin'})};
 await assert.rejects(()=>requireStagingOwner(noSession,p),(e:any)=>e.status===403&&e.message==='owner_session_missing');
 const bearer:any={...req,headers:new Headers({...Object.fromEntries(req.headers as any),authorization:'Bearer x'})};
 await assert.rejects(()=>requireStagingOwner(bearer,p),(e:any)=>e.status===403&&e.message==='owner_bearer_not_accepted');
 const badOrigin:any={...req,headers:new Headers({host:HOST,origin:'https://evil.example','sec-fetch-site':'same-origin',cookie:`${TENANT_SESSION_COOKIE}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`})};
 await assert.rejects(()=>requireStagingOwner(badOrigin,p),(e:any)=>e.status===403&&e.message==='owner_origin_mismatch');
 const badCsrf:any={...req,cookies:{get:()=>undefined}};
 await assert.rejects(()=>requireStagingOwner(badCsrf,p),(e:any)=>e.status===403&&e.message==='owner_antiforgery_missing');
});