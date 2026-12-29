/**
 * Every approval request Skill 87 sends and Command Center matches exactly: the page,
 * the workflow folder and the draft automation. With an openclaw-onboarding checkout
 * (OPENCLAW_ONBOARDING_ROOT, or beside this repository) they are built by the real Skill
 * code; without one the fixed copy of what that code built is used. After reviewing a
 * change in Skill 87, SKILL87_WRITE=1 writes the fixed copy again.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {NextRequest} from 'next/server';
import {POST as register} from '../../src/app/api/approval-requests/route';
import {decideApprovalRequest} from '../../src/lib/approval-requests';
import {create, run, setup} from '../../src/lib/ad-to-text/store';
import {submit} from '../../src/lib/ad-to-text/jobs';
import {workflowApproval, workflowOperator} from '../../src/lib/ad-to-text/workflow-approval';
import {resolveTenantContext, signTenantGrant} from '../../src/lib/auth/tenant-context';
import {getDb} from '../../src/lib/db';

const HOST='skill87.test.example', OWNER='owner@client.test', TOKEN='skill87-agent-token';
const p:any={enabled:true,pilotOnly:true,pilotContactIds:['c1'],conversationResponder:'native_ghl',tenantId:'tenant-87',companyId:'company-87',workspaceId:'workspace-87',locationId:'loc',installationId:'install',companyName:'Prov Co',locationName:'Prov Co',ownerSubject:OWNER,ownerChatId:'7770001234',domain:'prov.example.test',lines:['+12025550126'],calendars:[],guideBase:'',publicBase:'https://visits.prov.example.test/api/ad-to-text',commandOrigin:'https://'+HOST,permissionRevision:'grant'};
const answers={domain:p.domain,path:'/guide-pilot',line:p.lines[0],reentry:'once-per-campaign',timeZone:'America/New_York',offer:'Text  walkthrough',audience:'Private test contact',facts:'A private test.',goal:'guide',price:'Free',nextStep:'Explain the code.',destination:'https://prov.example.test/next',draft:'Hi, how does this work?',reply:'Here is how.',voice:'Warm and friendly',objection:'Gentle',style:'2',owner:'Pat Owner',backupOwner:'Pat Owner',founder:'Pat Owner'};
const fixtures=path.resolve(__dirname,'../fixtures/skill87');
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
let db:any, owner:any, runId='', sent:{page:any;folder:any;draftIntent:string};

test.before(async()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const locations=JSON.stringify([p]), services='[]';
  const release=JSON.stringify({schema:'ats.release.v1',channel:'pilot',centralOrigin:'https://central.87.test',profileHash:sha(locations),serviceHash:sha(services),ccRevision:'a'.repeat(40),onboardingRevision:'b'.repeat(40),recordHash:'c'.repeat(64),guideHash:''});
  Object.assign(process.env,{AD_TO_TEXT_ISOLATED_HOST:'1',AD_TO_TEXT_PILOT_ONLY:'1',AD_TO_TEXT_ENABLED:'1',CC_PUBLIC_URL:'https://'+HOST,
    AD_TO_TEXT_GUARD_URL:'https://private.example.test/v1/guard',AD_TO_TEXT_LOCATIONS:locations,AD_TO_TEXT_SERVICE_KEYS:services,AD_TO_TEXT_RELEASE:release,
    AD_TO_TEXT_RELEASE_SIGNATURE:sign(null,Buffer.from(release),privateKey).toString('base64'),
    AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}).toString(),
    AD_TO_TEXT_CENTRAL_ORIGIN:'https://central.87.test',AD_TO_TEXT_CC_REVISION:'a'.repeat(40),AD_TO_TEXT_ONBOARDING_REVISION:'b'.repeat(40),
    MC_INSTALLATION_ID:p.installationId,MC_TENANT_ID:p.tenantId,MC_COMPANY_ID:p.companyId,MC_API_TOKEN:TOKEN,MC_TENANT_SESSION_SECRET:'skill87-session-secret',
    MC_TENANT_REGISTRY_JSON:JSON.stringify({[HOST]:{tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,kind:'self',subjects:[OWNER],allowedEmails:[OWNER]}})});
  db=setup(getDb());
  // A fixed campaign id and code, so the fixed copy stays byte for byte what Skill 87 builds.
  const id='11111111-2222-4333-8444-555555555555';
  db.prepare("UPDATE ats_campaign SET id=?, prefix='AB1U' WHERE id=?").run(id,create(db,p,answers).id);
  const c=db.prepare('SELECT * FROM ats_campaign WHERE id=?').get(id);
  runId=submit(db,c,p,{revision:c.revision,capCents:0,approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false,suppliedArt:false}}).runId!;
  // The install stopped inside the workflow step, waiting for the owner.
  db.prepare("UPDATE ats_run SET stages=json_set(stages,'$.workflow','running') WHERE id=?").run(runId);
  const jwt=await signTenantGrant({purpose:'session',tenantId:p.tenantId,companyId:p.companyId,subject:OWNER,host:HOST,installationId:p.installationId,exp:Date.now()/1000+3600,nonce:'n1'});
  owner=await resolveTenantContext({headers:new Headers({host:HOST,cookie:'mc_tenant_session='+jwt})});
  const fixed=JSON.parse(readFileSync(path.join(fixtures,'sent.json'),'utf8'));
  const source=[process.env.OPENCLAW_ONBOARDING_ROOT,path.resolve(__dirname,'../../../openclaw-onboarding')]
    .find(root=>root&&existsSync(path.join(root,'87-ad-to-text-system/crm')));
  sent=source?JSON.parse(execFileSync('python3',[path.join(fixtures,'build.py'),source],{encoding:'utf8',timeout:120000,
    env:{PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,PYTHONDONTWRITEBYTECODE:'1'} as any,
    input:JSON.stringify({job:JSON.parse(run(db,runId)!.job),locationName:p.locationName})})):fixed;
  if(process.env.SKILL87_WRITE)writeFileSync(path.join(fixtures,'sent.json'),JSON.stringify(sent,null,1)+'\n');
  else assert.deepEqual(sent,fixed,'Skill 87 now sends something else: review it, then update sent.json');
});

async function ask(body:unknown){
  const res=await register(new NextRequest('https://'+HOST+'/api/approval-requests',{method:'POST',
    headers:{host:HOST,'content-type':'application/json',authorization:'Bearer '+TOKEN},body:JSON.stringify(body)}));
  return {code:res.status,...await res.json()} as Record<string,any>;
}
const approve=(id:string)=>assert.equal(decideApprovalRequest(owner,id,{decision:'approve'}).payload.status,'approved');

test('the page approval Skill 87 sends is taken, and nothing added to it',async()=>{
  assert.equal((await ask({...sent.page,summary:sent.page.summary+' '})).code,403);
  const asked=await ask(sent.page);
  assert.equal(asked.code,201,JSON.stringify(asked));
  approve(asked.request_id);
});

test('the folder approval Skill 87 sends is taken, and nothing added to it',async()=>{
  for(const change of [{requested_by:'someone'},{preview:{text:'x'}},{summary:sent.folder.summary+' '}])
    assert.equal((await ask({...sent.folder,...change})).code,403,JSON.stringify(change));
  const asked=await ask(sent.folder);
  assert.equal(asked.code,201,JSON.stringify(asked));
  approve(asked.request_id);
});

test('the draft automation Skill 87 compiles is asked for and approved',async()=>{
  const operator=await workflowOperator(p);
  const ask=()=>db.transaction(()=>workflowApproval(db,p,run(db,runId)!,{intent:sent.draftIntent} as any,operator))() as any;
  assert.equal(ask().status,'pending');
  approve((db.prepare("SELECT request_id FROM approval_requests WHERE action='workflow-create'").get() as any).request_id);
  const answer=ask();
  assert.equal(answer.status,'approved');
  assert.equal(answer.approval.plan_sha256,sha(sent.draftIntent));
});
