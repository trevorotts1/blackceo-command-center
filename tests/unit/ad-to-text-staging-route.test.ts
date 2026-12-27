import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash, createHmac } from 'node:crypto';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { POST, DELETE } from '../../src/app/api/ad-to-text/stage/route';
import { POST as routePOST } from '../../src/app/api/ad-to-text/[...path]/route';
import { getDb } from '../../src/lib/db';
import { setup, create, campaign, campaign as getCampaign } from '../../src/lib/ad-to-text/store';
import { signTenantGrant, TENANT_SESSION_COOKIE } from '../../src/lib/auth/tenant-context';
import { signCsrfToken, CSRF_COOKIE_NAME } from '../../src/lib/csrf-protection';
import { ownerSubjectForChatId } from '../../src/lib/auth/owner-login';
import { buildOwnerMapping, writeOwnerMapping } from '../../src/lib/auth/owner-mapping';

const HOST='stage-route.test.example'; const CENTRAL='https://central.stage.test';
const OWNER_CHAT='5252140759'; const OWNER_SUBJECT=ownerSubjectForChatId(OWNER_CHAT);
const CAMPAIGN='ec6c5849-a320-4f8e-b23d-5a5e6b7c1575';
const answers={domain:'blackceo.us',path:'/text-464u-pilot-01d941dda4',line:'+12026174181',reentry:'pilot-every-message',timeZone:'America/New_York',offer:'Try the Skill 87 text walkthrough',audience:'BlackCEO LLC private test contact only',facts:'See how a Priority Code starts a conversation.\nReview the text on your phone before sending.\nNo purchase or booking.',goal:'guide',price:'Free private test. No sale.',nextStep:'Explain how the Priority Code matched this walkthrough, then wait for a question. Stay in this text thread. Do not send links, sell, book or contact anyone else.',destination:'https://blackceo.us/text-464u-pilot-01d941dda4',draft:'Hi Trevor, how does the Priority Code work?',reply:'The Priority Code tells us which page you came from so we can answer your question here. This is the private BlackCEO walkthrough. What would you like to try next?',voice:'Warm and friendly',objection:'Gentle',style:'2',owner:'Trevor Otts',backupOwner:'Trevor Otts',founder:'Trevor Otts'};
const p:any={enabled:true,pilotOnly:true,pilotEveryMessage:true,pilotContactIds:['jdAS6045CpZtnB5zhwi0'],tenantId:'blackceo-fecbb3a167ef428baaf9108fcd4cc203',companyId:'blackceo',workspaceId:'marketing',locationId:'Mct54Bwi1KlNouGXQcDX',installationId:'f7b75387-8d6a-47a7-ad02-e4a055bd394a',companyName:'BlackCEO LLC',locationName:'BlackCEO LLC',ownerSubject:'trevor@blackceo.com',ownerChatId:OWNER_CHAT,domain:'blackceo.us',lines:['+12026174181'],calendars:[],guideBase:'',publicBase:'https://visits.stage.test/api/ad-to-text',commandOrigin:'https://'+HOST,permissionRevision:'managed-2133caf27a5a069ce60bced19fb6947a3fda57b598af0d450a8da2985078e2c2'};
const BODY={campaignId:CAMPAIGN,revision:3,approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false,suppliedArt:false},capCents:0};
const FRAGMENT='<div class="ats-frame">route fixture fragment</div>';
const scope={origin:p.commandOrigin,installationId:p.installationId,tenantId:p.tenantId,companyId:p.companyId,locationId:p.locationId,workspaceId:p.workspaceId,permissionRevision:p.permissionRevision};
const roles=['PORTAL','WRITER','EVENT','HISTORY','VISIT','REVIEW','DISPATCH','LAUNCH'];
const keys=Object.fromEntries(roles.map((r,i)=>[r,(i+1).toString(16).padStart(64,'a')]));
const svc=JSON.stringify([{scope,keys}]);
const loc=JSON.stringify([p]);
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const {publicKey,privateKey}=generateKeyPairSync('ed25519');
const release={schema:'ats.release.v1',channel:'pilot',centralOrigin:CENTRAL,profileHash:sha(loc),serviceHash:sha(svc),ccRevision:'a'.repeat(40),onboardingRevision:'b'.repeat(40),recordHash:'c'.repeat(64),guideHash:''};
const releaseRaw=JSON.stringify(release); const releaseSig=sign(null,Buffer.from(releaseRaw),privateKey).toString('base64');
let tmpdir=''; let db:any; let token=''; let csrf=''; let origFetch:any;
function box():any{return {host:HOST,origin:'https://'+HOST,'sec-fetch-site':'same-origin'};}
function req(body:any, opts:any={}){ const h=new Headers({host:HOST,origin:opts.origin||'https://'+HOST,'sec-fetch-site':'same-origin','content-type':'application/json'}); if(opts.token!==false&&token){h.set('cookie',`${TENANT_SESSION_COOKIE}=${token}; ${CSRF_COOKIE_NAME}=${csrf||''}`);} if(opts.authorization)h.set('authorization',opts.authorization); return {method:opts.method||'POST',headers:h,url:'https://'+HOST+'/api/ad-to-text/stage'+(opts.query||''),cookies:{get:(n:string)=>n===CSRF_COOKIE_NAME&&(opts.csrf!==false)?{value:csrf}:undefined},text:async()=>typeof body==='string'?body:JSON.stringify(body)} as any;}
test.before(async()=>{
 tmpdir=fs.mkdtempSync(path.join(os.tmpdir(),'stage-route-'));
 Object.assign(process.env,{NODE_ENV:'test',CC_PUBLIC_URL:'https://'+HOST,MC_INSTALLATION_ID:p.installationId,MC_COMPANY_ID:p.companyId,MC_TENANT_REGISTRY_JSON:JSON.stringify({[HOST]:{tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,kind:'self',allowedEmails:[p.ownerSubject]}}),MC_INTERVIEW_COOKIE_SECRET:'b'.repeat(64),MC_CSRF_COOKIE_SECRET:'c'.repeat(64),OPENCLAW_OWNER_CHAT_ID:OWNER_CHAT,CC_OWNER_MAPPING_FILE:path.join(tmpdir,'owner-mapping.json'),AD_TO_TEXT_LOCATIONS:loc,AD_TO_TEXT_SERVICE_KEYS:svc,AD_TO_TEXT_STATE_DIR:tmpdir,AD_TO_TEXT_CENTRAL_ORIGIN:CENTRAL,AD_TO_TEXT_PILOT_CENTRAL_ORIGIN:CENTRAL,AD_TO_TEXT_RELEASE:releaseRaw,AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}),AD_TO_TEXT_RELEASE_SIGNATURE:releaseSig,AD_TO_TEXT_CC_REVISION:release.ccRevision,AD_TO_TEXT_ONBOARDING_REVISION:release.onboardingRevision,AD_TO_TEXT_ENABLED:'0',AD_TO_TEXT_STOP_BUILDS:'1',AD_TO_TEXT_STAGING_SIGNING_SECRET:'a'.repeat(64),AD_TO_TEXT_STAGING_CANDIDATE_REF:'review-20261225T1100',AD_TO_TEXT_STAGING_CANDIDATE_SHA256:'3f5ea5f4b40d9cacdfaa1ab9ad4111cd0352f6046a4dddd53249e6206f123cd6',AD_TO_TEXT_STAGING_CANDIDATE_EXPIRES_AT:String(Math.floor(Date.now()/1000)+3600)});
 const rawProfile:any={...p}; delete rawProfile.enabled; delete rawProfile.guideBase; const profileFile=path.join(tmpdir,'profile-fields.json'); fs.writeFileSync(profileFile,JSON.stringify(rawProfile)); process.env.AD_TO_TEXT_STAGING_PROFILE_FILE=profileFile; delete process.env.AD_TO_TEXT_LOCATIONS; delete process.env.AD_TO_TEXT_RELEASE; delete process.env.AD_TO_TEXT_RELEASE_PUBLIC_KEY; delete process.env.AD_TO_TEXT_RELEASE_SIGNATURE;
 db=setup(getDb()); const c0=create(db,p,answers); db.prepare('UPDATE ats_campaign SET id=?,prefix=?,revision=3,step=10 WHERE id=?').run(CAMPAIGN,'464U',c0.id);
 token=await signTenantGrant({purpose:'session',sessionKind:'owner',tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,host:HOST,subject:OWNER_SUBJECT,exp:Math.floor(Date.now()/1000)+3600,nonce:'route-n1'}); csrf=(await signCsrfToken()).value;
 writeOwnerMapping(buildOwnerMapping({host:HOST,ownerEmail:p.ownerSubject,at:'2026-12-26T00:00:00.000Z'}));
 origFetch=globalThis.fetch; globalThis.fetch=(async()=>new Response(JSON.stringify({fragment:FRAGMENT}),{status:200,headers:{'content-type':'application/json'}})) as any;
});
test.after(()=>{ globalThis.fetch=origFetch; try{fs.rmSync(tmpdir,{recursive:true,force:true})}catch{} });
test('route POST stages rev3 via owner session at enabled=0; bad session/origin/revision fail; POST is idempotent',async()=>{
 const bad=await POST(req(BODY,{token:false})); assert.equal(bad.status,403); assert.deepEqual(await bad.json(),{error:'owner_session_missing'});
 const badOrigin=await POST(req(BODY,{origin:'https://evil.example'})); assert.equal(badOrigin.status,403); assert.deepEqual(await badOrigin.json(),{error:'owner_origin_mismatch'});
 const badRev=await POST(req({...BODY,revision:2})); assert.equal(badRev.status,409);
 const before=await POST(req(BODY)); assert.equal(before.status,200); const bj=await before.json(); assert.equal(bj.ok,true); assert.equal(bj.created,true); assert.equal(bj.staging.state,'staged'); assert.equal(bj.staging.campaignId,CAMPAIGN);
 assert.equal((db.prepare('SELECT count(*) c FROM ats_run').get() as any).c,0); assert.equal((db.prepare('SELECT count(*) c FROM ats_visit').get() as any).c,0);
 const again=await POST(req(BODY)); assert.equal(again.status,200); assert.equal((await again.json()).created,false);
 assert.equal(process.env.AD_TO_TEXT_ENABLED,'0'); assert.equal(process.env.AD_TO_TEXT_STOP_BUILDS,'1');
});
test('route DELETE is an audited abandoned state with retained row; bad auth still 403',async()=>{
 const bad=await DELETE(req(null,{method:'DELETE',token:false,query:'?campaignId='+CAMPAIGN+'&revision=3'})); assert.equal(bad.status,403);
 const ok=await DELETE(req(null,{method:'DELETE',query:'?campaignId='+CAMPAIGN+'&revision=3'})); assert.equal(ok.status,200); const j=await ok.json(); assert.equal(j.abandoned,true); assert.equal(j.state,'abandoned');
 const row:any=db.prepare('SELECT state,abandonedAt,abandonedBy FROM ats_stage WHERE stagingId=?').get(j.stagingId); assert.equal(row.state,'abandoned'); assert.ok(Number.isInteger(row.abandonedAt)); assert.equal(row.abandonedBy,OWNER_SUBJECT);
 assert.equal((db.prepare('SELECT count(*) c FROM ats_run').get() as any).c,0);
});

test('delegated malformed multipart upload is a 400 client refusal, not a 500', async () => {
 const previous = Object.fromEntries(['AD_TO_TEXT_LOCATIONS', 'AD_TO_TEXT_RELEASE', 'AD_TO_TEXT_RELEASE_PUBLIC_KEY',
   'AD_TO_TEXT_RELEASE_SIGNATURE', 'AD_TO_TEXT_SERVICE_KEYS', 'AD_TO_TEXT_ENABLED'].map(k => [k, process.env[k]]));
 try {
  Object.assign(process.env, {
   AD_TO_TEXT_LOCATIONS: loc, AD_TO_TEXT_RELEASE: releaseRaw, AD_TO_TEXT_SERVICE_KEYS: svc,
   AD_TO_TEXT_RELEASE_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
   AD_TO_TEXT_RELEASE_SIGNATURE: releaseSig, AD_TO_TEXT_ENABLED: '1',
  });
  db.exec('CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE)');
  db.exec('CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, company_id TEXT, archived_at TEXT)');
  db.prepare('INSERT OR IGNORE INTO companies (id,name,slug) VALUES (?,?,?)').run(p.companyId, p.companyName, p.companyId);
  db.prepare('INSERT OR IGNORE INTO workspaces (id,name,slug,company_id,archived_at) VALUES (?,?,?,?,NULL)')
    .run(p.workspaceId, 'Marketing', p.workspaceId, p.companyId);
  db.prepare('UPDATE workspaces SET company_id=?, archived_at=NULL WHERE id=?').run(p.companyId, p.workspaceId);
  const grant = 'browser-grant-fixture';
  db.exec('CREATE TABLE IF NOT EXISTS ats_portal_grant (id TEXT PRIMARY KEY, release TEXT NOT NULL, expires INTEGER NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO ats_portal_grant VALUES (?,?,?)')
    .run(sha(grant), sha(releaseRaw), Date.now() + 60000);
  const raw = JSON.stringify({
   grant, method: 'POST', path: 'assets', query: '', contentType: 'multipart/form-data; boundary=bad',
   payload: Buffer.from('--bad\r\n').toString('base64'), serviceScope: scope,
   requestNonce: '0123456789abcdef0123456789abcdef',
  });
  const stamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', keys.PORTAL).update(['ats.v2', 'portal', stamp, raw].join('\n')).digest('hex');
  const url = new URL('https://' + HOST + '/api/ad-to-text/portal');
  const headers = new Headers({ host: HOST, 'content-type': 'application/json', 'x-ats-time': stamp, 'x-ats-signature': signature });
  const req: any = {
   method: 'POST', url: url.href, nextUrl: { searchParams: url.searchParams }, headers,
   body: new Request(url.href, { method: 'POST', body: raw }).body, cookies: { get: () => undefined },
  };
  const res = await routePOST(req, { params: Promise.resolve({ path: ['portal'] }) });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'Use a single JPG, PNG or WebP image.' });
 } finally {
  for (const [key, value] of Object.entries(previous)) {
   if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
 }
});

test('delegated asset GET serves only photo and art assets, never a private mockup', async () => {
 const previous = Object.fromEntries(['AD_TO_TEXT_LOCATIONS', 'AD_TO_TEXT_RELEASE', 'AD_TO_TEXT_RELEASE_PUBLIC_KEY',
   'AD_TO_TEXT_RELEASE_SIGNATURE', 'AD_TO_TEXT_SERVICE_KEYS', 'AD_TO_TEXT_ENABLED'].map(k => [k, process.env[k]]));
 try {
  Object.assign(process.env, {
   AD_TO_TEXT_LOCATIONS: loc, AD_TO_TEXT_RELEASE: releaseRaw, AD_TO_TEXT_SERVICE_KEYS: svc,
   AD_TO_TEXT_RELEASE_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
   AD_TO_TEXT_RELEASE_SIGNATURE: releaseSig, AD_TO_TEXT_ENABLED: '1',
  });
  db.exec('CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE)');
  db.exec('CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, company_id TEXT, archived_at TEXT)');
  db.prepare('INSERT OR IGNORE INTO companies (id,name,slug) VALUES (?,?,?)').run(p.companyId, p.companyName, p.companyId);
  db.prepare('INSERT OR IGNORE INTO workspaces (id,name,slug,company_id,archived_at) VALUES (?,?,?,?,NULL)')
    .run(p.workspaceId, 'Marketing', p.workspaceId, p.companyId);
  db.prepare('UPDATE workspaces SET company_id=?, archived_at=NULL WHERE id=?').run(p.companyId, p.workspaceId);
  const grant = 'browser-grant-assets-fixture';
  db.exec('CREATE TABLE IF NOT EXISTS ats_portal_grant (id TEXT PRIMARY KEY, release TEXT NOT NULL, expires INTEGER NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO ats_portal_grant VALUES (?,?,?)')
    .run(sha(grant), sha(releaseRaw), Date.now() + 60000);
  const assets = [
   { id: '00000000-0000-4000-8000-0000000000a1', purpose: 'photo', data: 'photo-bytes' },
   { id: '00000000-0000-4000-8000-0000000000a2', purpose: 'art', data: 'art-bytes' },
   { id: '00000000-0000-4000-8000-0000000000a3', purpose: 'mockup', data: 'private-mockup-bytes' },
  ];
  for (const asset of assets) {
   db.prepare('INSERT OR REPLACE INTO ats_asset VALUES (?,?,?,?)')
     .run(asset.id, CAMPAIGN, 'image/webp', Buffer.from(asset.data));
   db.prepare('INSERT OR REPLACE INTO ats_asset_purpose VALUES (?,?)').run(asset.id, asset.purpose);
  }
  const getAsset = async (id: string, nonce: string) => {
   const raw = JSON.stringify({
    grant, method: 'GET', path: 'assets/' + id, query: '', contentType: '', payload: '',
    serviceScope: scope, requestNonce: nonce,
   });
   const stamp = String(Math.floor(Date.now() / 1000));
   const signature = createHmac('sha256', keys.PORTAL).update(['ats.v2', 'portal', stamp, raw].join('\n')).digest('hex');
   const url = new URL('https://' + HOST + '/api/ad-to-text/portal');
   const headers = new Headers({ host: HOST, 'content-type': 'application/json', 'x-ats-time': stamp, 'x-ats-signature': signature });
   const req: any = {
    method: 'POST', url: url.href, nextUrl: { searchParams: url.searchParams }, headers,
    body: new Request(url.href, { method: 'POST', body: raw }).body, cookies: { get: () => undefined },
   };
   return await routePOST(req, { params: Promise.resolve({ path: ['portal'] }) });
  };
  const photo = await getAsset(assets[0].id, 'a'.repeat(31) + '1');
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('content-type'), 'image/webp');
  assert.equal(await photo.text(), 'photo-bytes');
  const art = await getAsset(assets[1].id, 'a'.repeat(31) + '2');
  assert.equal(art.status, 200);
  assert.equal(await art.text(), 'art-bytes');
  const mockup = await getAsset(assets[2].id, 'a'.repeat(31) + '3');
  assert.equal(mockup.status, 404);
  assert.deepEqual(await mockup.json(), { error: 'Image unavailable.' });
 } finally {
  for (const [key, value] of Object.entries(previous)) {
   if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
 }
});
