/**
 * The isolated pilot Command Center may take one more request: publish the page of
 * the campaign it is building. The request below is the one Skill 87
 * crm/page_evidence.py sends through owner_approval.py.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {NextRequest} from 'next/server';
import {POST as register} from '../../src/app/api/approval-requests/route';
import {middleware} from '../../src/middleware';
import {decideApprovalRequest} from '../../src/lib/approval-requests';
import {create, setup} from '../../src/lib/ad-to-text/store';
import {submit} from '../../src/lib/ad-to-text/jobs';
import {resolveTenantContext, signTenantGrant} from '../../src/lib/auth/tenant-context';
import {getDb} from '../../src/lib/db';

const HOST='pilot-page.test.example', OWNER='owner@client.test', TOKEN='pilot-page-agent-token';
const p:any={enabled:true,pilotOnly:true,pilotContactIds:['c1'],conversationResponder:'native_ghl',tenantId:'tenant-page',companyId:'company-page',workspaceId:'workspace-page',locationId:'location-page',installationId:'install-page',companyName:'Prov Co',locationName:'Prov Co',ownerSubject:OWNER,ownerChatId:'7770001234',domain:'prov.example.test',lines:['+15555550101'],calendars:[],guideBase:'',publicBase:'https://visits.prov.example.test/api/ad-to-text',commandOrigin:'https://'+HOST,permissionRevision:'managed-1'};
const answers={domain:p.domain,line:p.lines[0],reentry:'once-per-campaign',timeZone:'America/New_York',offer:'Text walkthrough',audience:'Private test contact',facts:'A private test.',goal:'guide',price:'Free',nextStep:'Explain the code.',destination:'https://prov.example.test/next',draft:'Hi, how does this work?',reply:'Here is how.',voice:'Warm and friendly',objection:'Gentle',style:'2',owner:'Pat Owner',backupOwner:'Pat Owner',founder:'Pat Owner'};
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
let db:any, owner:any, runId='', campaignId='', url='', otherUrl='';

test.before(async()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const locations=JSON.stringify([p]), services='[]';
  const release=JSON.stringify({schema:'ats.release.v1',channel:'pilot',centralOrigin:'https://central.page.test',profileHash:sha(locations),serviceHash:sha(services),ccRevision:'a'.repeat(40),onboardingRevision:'b'.repeat(40),recordHash:'c'.repeat(64),guideHash:''});
  Object.assign(process.env,{AD_TO_TEXT_ISOLATED_HOST:'1',AD_TO_TEXT_PILOT_ONLY:'1',AD_TO_TEXT_ENABLED:'1',CC_PUBLIC_URL:'https://'+HOST,
    AD_TO_TEXT_LOCATIONS:locations,AD_TO_TEXT_SERVICE_KEYS:services,AD_TO_TEXT_RELEASE:release,
    AD_TO_TEXT_RELEASE_SIGNATURE:sign(null,Buffer.from(release),privateKey).toString('base64'),
    AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}).toString(),
    AD_TO_TEXT_CENTRAL_ORIGIN:'https://central.page.test',AD_TO_TEXT_CC_REVISION:'a'.repeat(40),AD_TO_TEXT_ONBOARDING_REVISION:'b'.repeat(40),
    MC_INSTALLATION_ID:p.installationId,MC_TENANT_ID:p.tenantId,MC_COMPANY_ID:p.companyId,MC_API_TOKEN:TOKEN,MC_TENANT_SESSION_SECRET:'pilot-page-session-secret',
    MC_TENANT_REGISTRY_JSON:JSON.stringify({[HOST]:{tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,kind:'self',subjects:[OWNER],allowedEmails:[OWNER]}})});
  db=setup(getDb());
  const c=create(db,p,answers), other=create(db,p,answers);
  campaignId=c.id; url='https://'+p.domain+JSON.parse(c.answers).path; otherUrl='https://'+p.domain+JSON.parse(other.answers).path;
  runId=submit(db,c,p,{revision:c.revision,capCents:0,approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false,suppliedArt:false}}).runId!;
  // The build stopped to wait for the owner, as the worker reports it.
  db.prepare("UPDATE ats_run SET status='Needs attention' WHERE id=?").run(runId);
  db.prepare("UPDATE ats_campaign SET status='Needs attention' WHERE id=?").run(campaignId);
  const jwt=await signTenantGrant({purpose:'session',tenantId:p.tenantId,companyId:p.companyId,subject:OWNER,host:HOST,installationId:p.installationId,exp:Date.now()/1000+3600,nonce:'n1'});
  owner=await resolveTenantContext({headers:new Headers({host:HOST,cookie:'mc_tenant_session='+jwt})});
});

/** page_evidence.review() -> owner_approval.request_approval(), field for field. */
function sent(page='page1', address=url, location=p.locationId){
  const fingerprint=sha('ats.page-publish.v1|'+location+page+address);
  const preview=`https://link.convertandflow.com/preview/${page}?notrack=true`;
  return {kind:'publish',location_id:location,action:'ad-to-text-page-publish',object_key:page,plan_sha256:fingerprint,
    title:'Publish your Ad to Text landing page',
    summary:`Look at the draft page first: ${preview} . Your yes is for that draft's code block, at ${address}. Publishing stops if its text has changed, or if another item, tracking code or custom CSS is found on the page; tracking code set on the whole funnel is not checked (page fingerprint ${fingerprint.slice(0,12)}).`,
    requested_by:'Ad to Text',preview:{links:[{label:'See the draft page',url:preview}]}} as Record<string,any>;
}
const request=(body:unknown,headers:Record<string,string>={authorization:'Bearer '+TOKEN},path='/api/approval-requests')=>
  new NextRequest('https://'+HOST+path,{method:'POST',headers:{host:HOST,'content-type':'application/json',...headers},body:JSON.stringify(body)});
async function ask(body:unknown,headers?:Record<string,string>){
  const res=await register(request(body,headers));
  return {code:res.status,...await res.json()} as Record<string,any>;
}
const refused=async(body:unknown,why:string)=>assert.equal((await ask(body)).code,403,why);
async function withRow(table:'ats_run'|'ats_campaign', set:string, id:string, fn:()=>Promise<void>){
  const before=db.prepare('SELECT * FROM '+table+' WHERE id=?').get(id) as Record<string,unknown>;
  db.prepare('UPDATE '+table+' SET '+set+' WHERE id=?').run(id);
  try{ await fn(); }finally{
    const keys=Object.keys(before);
    db.prepare('UPDATE '+table+' SET '+keys.map(k=>k+'=?').join(',')+' WHERE id=?').run(...keys.map(k=>before[k]),id);
  }
}

test('the pilot takes the page request, the signed-in owner answers it, and it dies with the build',async()=>{
  assert.equal((await middleware(request(sent()))).status,200,'the middleware lets the operator ask');
  const first=await ask(sent());
  assert.equal(first.code,201);
  const job=JSON.parse((db.prepare('SELECT job FROM ats_run WHERE id=?').get(runId) as any).job);
  assert.equal(first.expires_at,new Date(job.expires).toISOString());
  assert.equal((await ask(sent())).request_id,first.request_id);
  const yes=decideApprovalRequest(owner,first.request_id,{decision:'approve'});
  assert.deepEqual([yes.status,yes.payload.status],[200,'approved']);
});

test('only one page, for the campaign being built, at this location',async()=>{
  await refused(sent('page2'),'a second page');
  await refused(sent('page1',otherUrl),'another campaign address');
  await refused(sent('page1',url,'location-elsewhere'),'another location');
  await withRow('ats_run',`bindings='{"pageId":"saved-page"}'`,runId,()=>refused(sent(),'not the saved page'));
});

test('every other request the pilot refused stays refused',async()=>{
  const good=sent();
  for(const [field,value] of Object.entries({kind:'automation_write',action:'publish',title:'Other',summary:good.summary+' Also pay.',
      requested_by:'agent',plan_sha256:'b'.repeat(64),object_key:'../x',preview:{text:'Different words'}}))
    await refused({...good,[field]:value},field);
  await refused({...good,cap_minor:100,currency:'USD'},'extra fields');
  await refused({...good,choices:[{key:'a',label:'A'}]},'choices');
  for(const kind of ['publish','paid_asset_budget','plan_build','automation_write','copy'])
    await refused({kind,location_id:p.locationId,action:'x',object_key:'y',plan_sha256:'a'.repeat(64),title:'t',summary:'s'},kind);
});

test('a finished, paused, edited or expired build is refused',async()=>{
  await withRow('ats_run',"status='Published'",runId,()=>refused(sent(),'published'));
  await withRow('ats_campaign','revision=revision+1',campaignId,()=>refused(sent(),'edited'));
  await withRow('ats_campaign','runId=NULL',campaignId,()=>refused(sent(),'no build'));
  const job=JSON.parse((db.prepare('SELECT job FROM ats_run WHERE id=?').get(runId) as any).job);
  const realNow=Date.now; Date.now=()=>job.expires+1;
  try{ await refused(sent(),'expired'); }finally{ Date.now=realNow; }
  const kept=process.env.AD_TO_TEXT_RELEASE_SIGNATURE;
  process.env.AD_TO_TEXT_RELEASE_SIGNATURE='';
  try{ await refused(sent(),'release no longer approved'); }finally{ process.env.AD_TO_TEXT_RELEASE_SIGNATURE=kept; }
});

test('a build whose job is no longer authorized is refused',async()=>{
  // Permission changed since the job was issued; status, revision and expiry are all still good.
  await withRow('ats_run',"job=json_set(job,'$.permissionRevision','managed-0')",runId,()=>refused(sent(),'not authorized'));
  assert.equal((await ask(sent())).code,200,'the same request is taken once the job is authorized again');
});

test('nobody unsigned can ask or answer',async()=>{
  assert.equal((await ask(sent(),{})).code,403);
  assert.equal((await ask(sent(),{authorization:'Bearer wrong'})).code,403);
  assert.equal((await middleware(request(sent(),{}))).status,404);
  assert.equal((await middleware(request(sent(),{authorization:'Bearer wrong'}))).status,404);
  const answer=request({},{origin:'https://'+HOST,'next-action':'x'},'/approvals/00000000-0000-0000-0000-000000000000');
  assert.equal((await middleware(answer)).status,404);
});
