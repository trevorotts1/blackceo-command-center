/**
 * The owner approval button for the Ad to Text setup summary.
 * Drives the real signed service route, the real owner decision and chat paths,
 * and the real approval card, against an isolated DB. One test per rule.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, createHmac, generateKeyPairSync, randomBytes, sign} from 'node:crypto';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {NextRequest} from 'next/server';
import {POST as service} from '../../src/app/api/ad-to-text/[...path]/route';
import {POST as register} from '../../src/app/api/approval-requests/route';
import {ApprovalCard} from '../../src/components/approvals/ApprovalCard';
import {decideApprovalRequest, loadApprovalRequest} from '../../src/lib/approval-requests';
import {decideApprovalFromChat} from '../../src/lib/chat-approvals';
import {serviceRole} from '../../src/lib/ad-to-text/service-actions';
import {create, setup} from '../../src/lib/ad-to-text/store';
import {resolveTenantContext, signTenantGrant} from '../../src/lib/auth/tenant-context';
import {getDb} from '../../src/lib/db';

const HOST='setup-approval.test.example';
const OWNER='owner@client.test', MATE='teammate@client.test', TOKEN='setup-approval-agent-token';
const SUMMARY='Business: Prov Co\nGoal: send the guide\nWorking hours: 9 to 5\nSetup check code: '+'a'.repeat(64);
const p:any={enabled:true,pilotOnly:true,pilotContactIds:['c1'],tenantId:'tenant-setup',companyId:'company-setup',workspaceId:'workspace-setup',locationId:'location-setup',installationId:'install-setup',companyName:'Prov Co',locationName:'Prov Co',ownerSubject:OWNER,ownerChatId:'7770001234',domain:'prov.example.test',lines:['+15555550101'],calendars:[],guideBase:'',publicBase:'https://visits.prov.example.test/api/ad-to-text',commandOrigin:'https://'+HOST,permissionRevision:'perm-1'};
const scope={origin:p.commandOrigin,installationId:p.installationId,tenantId:p.tenantId,companyId:p.companyId,locationId:p.locationId,workspaceId:p.workspaceId,permissionRevision:p.permissionRevision};
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const keys=Object.fromEntries(['PORTAL','WRITER','EVENT','HISTORY','VISIT','REVIEW','DISPATCH','LAUNCH'].map(r=>[r,sha('key:'+r)]));
let db:any, campaignId='', otherCampaignId='', owner:any, teammate:any, stranger:any, agent:any;

async function session(subject:string, tenantId=p.tenantId, host=HOST){
  const jwt=await signTenantGrant({purpose:'session',tenantId,companyId:p.companyId,subject,host,
    installationId:p.installationId,exp:Date.now()/1000+3600,nonce:'n-'+subject});
  return resolveTenantContext({headers:new Headers({host,cookie:'mc_tenant_session='+jwt})});
}
test.before(async()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const locations=JSON.stringify([p]), services=JSON.stringify([{scope,keys}]);
  const release=JSON.stringify({schema:'ats.release.v1',channel:'pilot',centralOrigin:'https://central.setup.test',profileHash:sha(locations),serviceHash:sha(services),ccRevision:'a'.repeat(40),onboardingRevision:'b'.repeat(40),recordHash:'c'.repeat(64),guideHash:''});
  Object.assign(process.env,{AD_TO_TEXT_ENABLED:'1',AD_TO_TEXT_LOCATIONS:locations,AD_TO_TEXT_SERVICE_KEYS:services,
    AD_TO_TEXT_RELEASE:release,AD_TO_TEXT_RELEASE_SIGNATURE:sign(null,Buffer.from(release),privateKey).toString('base64'),
    AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}).toString(),
    AD_TO_TEXT_CENTRAL_ORIGIN:'https://central.setup.test',AD_TO_TEXT_CC_REVISION:'a'.repeat(40),AD_TO_TEXT_ONBOARDING_REVISION:'b'.repeat(40),
    MC_INSTALLATION_ID:p.installationId,MC_API_TOKEN:TOKEN,MC_TENANT_SESSION_SECRET:'setup-approval-session-secret',
    MC_TENANT_REGISTRY_JSON:JSON.stringify({
      [HOST]:{tenantId:p.tenantId,companyId:p.companyId,installationId:p.installationId,kind:'self',subjects:[OWNER,MATE]},
      'other.test.example':{tenantId:'tenant-other',companyId:p.companyId,installationId:p.installationId,kind:'self',subjects:['other@else.test']},
    })});
  db=setup(getDb());
  db.prepare('INSERT OR IGNORE INTO companies (id,name,slug) VALUES (?,?,?)').run(p.companyId,p.companyName,p.companyId);
  db.prepare('INSERT OR IGNORE INTO workspaces (id,name,slug,company_id) VALUES (?,?,?,?)').run(p.workspaceId,'Marketing',p.workspaceId,p.companyId);
  campaignId=create(db,p).id; otherCampaignId=create(db,p).id;
  owner=await session(OWNER); teammate=await session(MATE);
  stranger=await session('other@else.test','tenant-other','other.test.example');
  agent=await resolveTenantContext({headers:new Headers({host:HOST,authorization:'Bearer '+TOKEN})});
});
test.beforeEach(()=>{ db.prepare('DELETE FROM approval_requests').run(); });

async function call(body:Record<string,unknown>={}, role='WRITER'){
  const raw=JSON.stringify({campaignId,summary:SUMMARY,...body,serviceScope:scope,requestNonce:randomBytes(16).toString('hex')});
  const stamp=String(Math.floor(Date.now()/1000));
  const url='https://'+HOST+'/api/ad-to-text/setup-approval';
  const res=await service(new NextRequest(url,{method:'POST',body:raw,headers:{host:HOST,'content-type':'application/json','x-ats-time':stamp,
    'x-ats-signature':createHmac('sha256',keys[role]).update(['ats.v2','setup-approval',stamp,raw].join('\n')).digest('hex')}}),
    {params:Promise.resolve({path:['setup-approval']})});
  return {code:res.status,...await res.json()} as Record<string,any>;
}
const approve=(id:string,ctx=owner)=>decideApprovalRequest(ctx,id,{decision:'approve'});
const row=(id:string)=>db.prepare('SELECT * FROM approval_requests WHERE request_id=?').get(id) as any;
async function approved(){ const first=await call(); assert.equal(approve(first.requestId).status,200); return first; }

test('the owner sees the words, presses Approve, and the yes is bound to their exact digest',async()=>{
  assert.equal(serviceRole('setup-approval'),'WRITER');
  const first=await call();
  assert.deepEqual([first.code,first.status,first.planSha256],[200,'pending',sha(SUMMARY)]);
  assert.equal(first.reviewPath,'/approvals/'+first.requestId);
  const html=renderToStaticMarkup(createElement(ApprovalCard,{item:loadApprovalRequest(p.tenantId,first.requestId)!,detail:true}));
  for(const words of ['Check your Ad to Text setup','Working hours: 9 to 5','Approving does not publish or send anything','Your yes works one time'])
    assert.ok(html.includes(words),words);
  assert.match(html,/<button type="button"[^>]*>Approve<\/button>/); // a real button: keyboard and screen reader
  assert.equal((await call()).requestId,first.requestId,'asking again does not make a second request');
  approve(first.requestId);
  const yes=await call();
  assert.deepEqual([yes.status,yes.planSha256,yes.campaignId,yes.locationId,yes.approvedBy,yes.requestId],
    ['approved',sha(SUMMARY),campaignId,p.locationId,OWNER,first.requestId]);
  assert.equal(yes.approvalId,row(first.requestId).approval_id);
});

test('an agent, the operator token and another business cannot approve',async()=>{
  const first=await call();
  assert.equal(approve(first.requestId,agent).status,403);
  assert.equal(approve(first.requestId,stranger).status,404);
  assert.equal(row(first.requestId).status,'pending');
  assert.equal((await call()).status,'pending');
});

test('a yes relayed by an agent from chat is refused',async()=>{
  const first=await call();
  const relayed=decideApprovalFromChat(agent,first.requestId,{decision:'approve',channel:'slack',
    source_message_ref:'slack:C1:m1',verbatim_text:'yes approve'});
  assert.equal(relayed.status,200,'the chat door took it, so the setup check must not');
  assert.equal((await call()).status,'refused');
  const again=await call();
  assert.equal(again.status,'pending'); assert.notEqual(again.requestId,first.requestId);
});

test('the owner\'s own chat yes is refused: only the button counts',async()=>{
  // The chat door records a chat id, never the owner's sign-in, so plant the record: a real
  // button yes by the owner, changed only in that its source is a verified chat message.
  const first=await approved();
  const real=db.prepare('SELECT * FROM launch_approvals WHERE approval_id=?').get(row(first.requestId).approval_id);
  const chat={...real,approval_id:'11111111-1111-4111-8111-111111111111',
    source_message_ref:real.source_message_ref+':chat:telegram:'+p.ownerChatId+':55'};
  const cols=Object.keys(chat);
  db.prepare(`INSERT INTO launch_approvals (${cols.join()}) VALUES (${cols.map(()=>'?').join()})`).run(...cols.map(k=>chat[k]));
  db.prepare('UPDATE approval_requests SET approval_id=? WHERE request_id=?').run(chat.approval_id,first.requestId);
  assert.equal((await call()).status,'refused');
});

test('a signed-in teammate who is not the owner does not count',async()=>{
  const first=await call();
  assert.equal(approve(first.requestId,teammate).status,200);
  assert.equal((await call()).status,'refused');
  assert.equal((await call()).status,'pending');
});

test('any change to the summary, or another campaign, needs a new approval',async()=>{
  await approved();
  const changed=await call({summary:SUMMARY+' '});
  assert.equal(changed.status,'pending'); assert.notEqual(changed.planSha256,sha(SUMMARY));
  assert.equal((await call({campaignId:otherCampaignId})).status,'pending');
});

test('a campaign from another location is refused',async()=>{
  const id=create(db,{...p,locationId:'location-elsewhere'}).id;
  assert.equal((await call({campaignId:id})).code,404);
});

test('the yes works one time',async()=>{
  const first=await approved();
  const used=await call();
  assert.equal(used.status,'approved');
  assert.equal(db.prepare('SELECT revoked FROM launch_approvals WHERE approval_id=?').get(used.approvalId).revoked,1);
  const next=await call();
  assert.equal(next.status,'pending'); assert.notEqual(next.requestId,first.requestId);
});

test('it expires after one day',async()=>{
  const first=await approved();
  const life=Date.parse(row(first.requestId).expires_at)-Date.now();
  assert.ok(life>23*3600000 && life<=24*3600000);
  db.prepare('UPDATE approval_requests SET expires_at=? WHERE request_id=?').run(new Date(Date.now()-1000).toISOString(),first.requestId);
  assert.equal((await call()).status,'pending');
});

test('denied stays denied; a missing or unreadable record is a refusal',async()=>{
  const first=await call();
  decideApprovalRequest(owner,first.requestId,{decision:'request_changes',note:'Wrong hours'});
  for(const reply of [await call(),await call()])assert.deepEqual([reply.status,reply.note],['changes_requested','Wrong hours']);
  const fresh=await call({summary:'new words'});
  db.prepare("UPDATE approval_requests SET status='approved',decided_by=?,approval_id='00000000-0000-0000-0000-000000000000' WHERE request_id=?")
    .run(OWNER,fresh.requestId);
  assert.equal((await call({summary:'new words'})).status,'refused');
  assert.equal((await call({campaignId:'missing'})).code,404);
  assert.equal((await call({summary:''})).code,400);
  assert.equal((await call({},'EVENT')).code,403);
});

test('approving publishes and sends nothing',async()=>{
  const real=globalThis.fetch; let calls=0;
  globalThis.fetch=(async()=>{calls++; throw new Error('no network');}) as typeof fetch;
  try{
    const counts=()=>['ats_run','ats_events','ats_notice'].map(t=>db.prepare('SELECT COUNT(*) n FROM '+t).get().n);
    const before=counts();
    await approved();
    assert.equal((await call()).status,'approved');
    assert.deepEqual(counts(),before); assert.equal(calls,0);
  }finally{ globalThis.fetch=real; }
});

test('the general agent door cannot write a look-alike setup request',async()=>{
  for(const action of ['ad-to-text-setup',' ad-to-text-setup ']){
    const res=await register(new NextRequest('https://'+HOST+'/api/approval-requests',{method:'POST',
      headers:{host:HOST,authorization:'Bearer '+TOKEN,'content-type':'application/json'},
      body:JSON.stringify({kind:'automation_write',location_id:p.locationId,action,object_key:campaignId,
        plan_sha256:sha(SUMMARY),title:'x',summary:'x',preview:{text:'Different words'}})}));
    assert.equal(res.status,403);
  }
});
