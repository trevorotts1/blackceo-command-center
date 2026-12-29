/** Owner decisions for managed drafts and the setup summary. No machine role can decide a request. */
import {isDeepStrictEqual} from 'node:util';
import {createApprovalRequest, getApprovalRequest} from '@/lib/approval-requests';
import {getLaunchApproval} from '@/lib/launch-approvals';
import {parseSavedSmsReplyTrigger} from './sms-trigger';
import {validateClaimedBranch,validateSavedActionOutput,hasPilotContactEmailCondition,type ClaimExpectation,type Guard4PilotContext} from './workflow-runtime-output';
import {resolveTenantContext, type TenantContext} from '@/lib/auth/tenant-context';
import {external,requireResponder} from './responder-binding';
import {SETUP_APPROVAL_ACTION} from './service-actions';
import {ownerSubjectForChatId} from '@/lib/auth/owner-login';
import {campaign, digest, requireThat, run, type Campaign, type DB, type Profile, type Run} from './store';
import {jobAuthorized, locked, type Body} from './jobs';

// Reviewed guard response paths (GHL webhook action 1 -> response.*). These are
// fixed contract names, not inferred from the condition list being validated.
const GUARD_RESPONSE_FIELDS={decisionField:'1.response.decision',responseCampaignField:'1.response.campaignId',responseRevisionField:'1.response.revision'} as const;

// Only Command Center has this bearer. Authenticate in process, without a
// network call, owner cookie, forwarded browser headers or client-supplied URL.
export async function workflowOperator(p:Profile) {
  requireThat(p.commandOrigin && process.env.MC_API_TOKEN, 'Configure the Command Center operator.', 503);
  const operator = await resolveTenantContext({headers:new Headers({
    host:new URL(p.commandOrigin).host, authorization:'Bearer '+process.env.MC_API_TOKEN
  })});
  requireThat(operator.kind==='self' && operator.subject==='operator:api' &&
    operator.tenantId===p.tenantId && operator.companyId===p.companyId &&
    operator.installationId===p.installationId, 'The approval service belongs to a different installation.',403);
  return operator;
}

// Saved workflow runtime output (item 8) at the existing saved-draft approval
// seam. The claimed if_else branch and the saved guard webhook response must
// both prove exactly decision==claimed, campaignId and revision. No new route,
// approval or scoring; events.incoming remains the ownership/DND authority.
export function validateWorkflowRuntimeDraft(intent:any, pilot?:Guard4PilotContext):{ok:true}|{ok:false;reason:string} {
  const draft=intent?.draft, scope=intent?.scope;
  const templates=Array.isArray(draft?.templates)?draft.templates:[];
  const ifElse=templates.find((t:any)=>t?.type==='if_else');
  const guard=templates.find((t:any)=>t?.type==='custom_webhook' && t?.attributes?.webhookResponse!==undefined);
  const expected:ClaimExpectation={campaignId:scope?.campaignId,revision:scope?.revision,locationId:scope?.locationId,
    ...GUARD_RESPONSE_FIELDS,...(pilot?{pilot}:{})};
  const branchCheck=validateClaimedBranch(ifElse,expected);
  if(!branchCheck.ok)return branchCheck;
  const replyCheck=validateSavedActionOutput(guard?.attributes?.webhookResponse,expected);
  if(!replyCheck.ok)return replyCheck;
  return {ok:true};
}

// GUARD4 pilot mode: the real 4-condition branch's contact_detail/email equality
// may only trust the exact email returned by an independent authenticated CRM
// contact GET for the profile's single pilot contact at the signed location.
// The runtime claim gate remains events.incoming's requirePilotContact(p,b),
// which runs before any lookup and requires b.contactId to be that pilot contact.
export async function guard4PilotAuthority(
  p:Profile, intent:any, fetcher:(url:string, init:RequestInit)=>Promise<Response> = fetch
):Promise<Guard4PilotContext|undefined> {
  if(p.pilotOnly!==true||!Array.isArray(p.pilotContactIds)||p.pilotContactIds.length!==1)return undefined;
  if(intent?.scope?.locationId!==p.locationId)return undefined;
  const contactId=p.pilotContactIds[0];
  if(typeof contactId!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(contactId))return undefined;
  const templates=Array.isArray(intent?.draft?.templates)?intent.draft.templates:[];
  const ifElse=templates.find((t:any)=>t?.type==='if_else');
  if(!hasPilotContactEmailCondition(ifElse))return undefined;
  const token=process.env.GOHIGHLEVEL_API_KEY;
  if(!token)return undefined;
  try{
    const response=await fetcher('https://services.leadconnectorhq.com/contacts/'+encodeURIComponent(contactId),{
      method:'GET',headers:{Authorization:'Bearer '+token,Version:'v3',Accept:'application/json'},
      signal:AbortSignal.timeout(15000),
    });
    if(!response.ok)return undefined;
    const payload=await response.json() as any;
    const contact=payload?.contact??payload;
    if(!contact||contact.id!==contactId||contact.locationId!==p.locationId||
      typeof contact.email!=='string'||!contact.email)return undefined;
    const observedAtMs=Date.now();
    return {pilotOnly:true,pilotContactIds:[contactId],emailEvidence:{
      source:'authenticated-crm-get',authenticated:true,locationId:p.locationId,contactId,email:contact.email,observedAtMs,
      evidenceRef:'crm-contact-v3-get:'+digest(JSON.stringify([p.locationId,contactId,observedAtMs])),
    }};
  }catch{return undefined;}
}

// Only the managed guard and terminal are allowed in an external approval.
// Skill 44 independently verifies the connection and the saved graph on readback.
export function validateExternalWorkflow(intent:any,job:any){
  try{
    const nodes=intent.draft.templates;
    if(!Array.isArray(nodes)||nodes.length!==2||!external(job.conversationResponder)||
       intent.conversationResponder!==job.conversationResponder||intent.responderDigest!==job.responderDigest||
       !/^[a-f0-9]{64}$/.test(job.responderDigest)||Object.hasOwn(intent,'translationReceipt')||
       Object.hasOwn(intent,'agentId')||job.approvals.nativeTranslation!==false)return false;
    const [guard,end]=nodes, attr=guard.attributes;
    if(guard.type!=='custom_webhook'||end.type!=='end'||guard.order!==0||end.order!==1||
       ![guard.id,end.id].every(v=>typeof v==='string'&&v.trim())||guard.id===end.id||
       guard.parentKey!==null||guard.next!==end.id||end.parentKey!==guard.id||
       guard.branches||end.branches||end.next||attr.method!=='POST'||
       Object.keys(end.attributes||{}).some(k=>!['type','__customInputs__'].includes(k))||
       (attr.headers?.length||attr.parameters?.length||attr.body?.keyValueData?.length)||
       attr.authorization?.data!=null)return false;
    // One server instance serves one signed installation. The operator pins
    // the exact guard and opaque account-specific expressions independently
    // from the WRITER draft. No URL or merge-field defaults are safe here.
    const endpoint=process.env.AD_TO_TEXT_GUARD_URL;
    const configured=process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS;
    if(!endpoint||attr.url!==endpoint||!configured||
       Object.hasOwn(attr,'GUARD_URL')||Object.hasOwn(attr,'GUARD_BODY'))return false;
    const url=new URL(endpoint);
    if(url.protocol!=='https:'||url.origin+'/v1/guard'!==endpoint||url.port)return false;
    const reviewed=JSON.parse(configured);
    const keys=['messageId','contactId','conversationId'];
    if(!reviewed||Array.isArray(reviewed)||Object.keys(reviewed).length!==keys.length||
       !keys.every(k=>typeof reviewed[k]==='string' && reviewed[k].trim())||
       new Set(keys.map(k=>reviewed[k])).size!==keys.length)return false;
    const wrapped=attr.body && typeof attr.body==='object' && Object.hasOwn(attr.body,'rawData');
    if(wrapped && (Object.keys(attr.body).some(k=>!['rawData','contentType','keyValueData'].includes(k))||
        (attr.body.contentType!==undefined&&attr.body.contentType!=='application/json')||
        (attr.body.keyValueData!=null && (typeof attr.body.keyValueData!=='object'||Object.keys(attr.body.keyValueData).length))))return false;
    const raw=wrapped?attr.body.rawData:attr.body;
    const body=typeof raw==='string'?JSON.parse(raw):raw;
    return !!body && body.to===job.number && body.locationId===job.locationId &&
      body.campaignId===job.campaignId && body.revision===job.revision && body.pilot===job.pilotOnly &&
      Object.keys(body).length===8 && keys.every(k=>body[k]===reviewed[k]);
  }catch{return false;}
}

// Called inside the same immediate transaction as signed WRITER nonce
// consumption and the live lease, controller and plan checks.
export function workflowApproval(db:DB,p:Profile,r:Run,b:Body,operator:TenantContext,pilot?:Guard4PilotContext) {
  const denied='Review this workflow in Command Center before installing it.';
  const job=JSON.parse(r.job);
  requireResponder(p,job);
  const managed=external(job.conversationResponder);
  requireThat(job.command==='install' && !job.adoptionOnly && job.approvals?.crmWrites===true &&
    job.expires>Date.now() && job.number===job.answers.line &&
    JSON.parse(r.stages).workflow==='running' && operator.tenantId===p.tenantId &&
    operator.subject==='operator:api',denied,403);
  // Python supplies its exact canonical bytes as a string. Re-serializing an
  // arbitrary native graph in JavaScript could change floating point literals.
  requireThat(typeof b.intent==='string' && b.intent.length<=256000,denied);
  const intent=JSON.parse(b.intent),draft=intent?.draft, scope=intent?.scope;
  const stable=digest(JSON.stringify({campaignId:r.campaign,companyId:p.companyId,locationId:p.locationId})).slice(0,10);
  const offer=Array.from(job.answers.offer.trim().replace(/\s+/gu,' ')).slice(0,120).join('');
  const name='ZHC Ad to Text '+offer+' '+stable+' R'+r.revision;
  const smsTrigger=parseSavedSmsReplyTrigger(draft?.trigger);
  const prefix=job.prefix+'-';
  requireThat(intent?.installationId===p.installationId && intent.permissionRevision===p.permissionRevision &&
    scope?.companyId===p.companyId && scope.workspaceId===p.workspaceId && scope.locationId===p.locationId &&
    scope.campaignId===r.campaign && scope.revision===r.revision && intent.line===job.number &&
    draft?.name===name && draft.folderId &&
    draft.allowMultiple=== (job.answers.reentry==='repeat' || (job.answers.reentry==='pilot-every-message' && p.pilotOnly===true && p.pilotEveryMessage===true && job.pilotOnly===true && job.pilotEveryMessage===true)) &&
    smsTrigger!==null && smsTrigger.bodyContainsAnyOf.length===1 && smsTrigger.bodyContainsAnyOf[0]===prefix &&
    Array.isArray(draft.templates),denied,403);
  if(managed){
    requireThat(validateExternalWorkflow(intent,job),denied,403);
  }else{
    requireThat(!Object.hasOwn(intent,'conversationResponder') && !Object.hasOwn(intent,'responderDigest') &&
      intent.translationReceipt && draft.templates.length===6 &&
      draft.templates[3]?.type==='update_conversation_ai_status' &&
      draft.templates[3].attributes?.status==='active' &&
      draft.templates[3].attributes.assignedEmployeeId,denied,403);
    const runtimeCheck=validateWorkflowRuntimeDraft(intent,pilot);
    requireThat(runtimeCheck.ok,denied+(runtimeCheck.ok?'':' ('+runtimeCheck.reason+')'),403);
  }
  const from=job.bindings?.templateSourceRevision;
  if(from){
    const prior=intent.revisionOf;
    requireThat(prior?.revision===from && prior.workflowId===job.bindings.workflowId &&
      prior.workflowDigest===job.bindings.workflowDigest && draft.folderId===job.bindings.workflowFolderId &&
      (managed||draft.templates[3].attributes.assignedEmployeeId===job.bindings.agentId),denied,403);
  }else requireThat(!Object.hasOwn(intent,'revisionOf'),denied,403);
  const hash=digest(b.intent);
  const saved=db.prepare("SELECT data FROM ats_events WHERE runId=? AND eventId='workflow-request'")
    .get(r.id) as {data:string}|undefined;
  const identity={kind:'automation_write',location_id:p.locationId,action:from?'workflow-update':'workflow-create',object_key:from?job.bindings.workflowId:name,plan_sha256:hash};
  const summary=(from?'Update the existing paused workflow for ':'Create one inactive workflow for ')+offer+'. Match incoming texts to the number ending in '+
    job.number.slice(-4)+' that contain Priority Code '+prefix+'. '+
    (managed?'Keep the existing conversation responder. End after the eligibility check. ':
      'Check permission and conversation ownership before assigning the approved AI agent. ')+
    (draft.allowMultiple?'Allow eligible repeat entries.':'Allow one entry per customer.')+
    (from?' This approval only updates the paused draft.':' This approval only creates a draft.')+' It cannot publish the workflow or send texts.';
  const prior=saved ? JSON.parse(saved.data) : null;
  requireThat(!prior || prior.hash===hash,denied,409);
  const result=prior ? getApprovalRequest(operator.tenantId,prior.id) : createApprovalRequest(operator,{
    ...identity,title:'Review your Ad to Text workflow draft',summary,
    requested_by:'Ad to Text',expires_at:new Date(job.expires).toISOString()
  });
  const request=result.payload;
  requireThat((result.status===200||result.status===201) && typeof request.request_id==='string' &&
    Object.entries(identity).every(([k,v])=>request[k]===v) && request.summary===summary,denied,409);
  if(!saved) db.prepare('INSERT INTO ats_events VALUES (?,?,?,?)')
    .run(r.id,'workflow-request',JSON.stringify({id:request.request_id,hash}),Date.now());
  if(request.status!=='approved')return {status:request.status};
  requireThat(typeof request.approval_id==='string' && request.decided_by===p.ownerSubject,denied,403);
  const live=getLaunchApproval(operator.tenantId,request.approval_id);
  const a=live.payload;
  requireThat(live.status===200 && a.active===true && a.revoked===false &&
    a.approval_id===request.approval_id && a.request_id===request.request_id &&
    a.tenant_id===operator.tenantId && a.client_identity_ref===p.ownerSubject &&
    a.approver===p.ownerSubject && a.verification_class==='authenticated_platform_record' &&
    a.plan_hash==='sha256:'+hash && Object.entries(identity).every(([k,v])=>a[k]===v),denied,403);
  if(managed){
    const data=JSON.stringify({hash,responderDigest:job.responderDigest,approvalId:a.approval_id});
    db.prepare("INSERT OR IGNORE INTO ats_events VALUES(?,?,?,?)").run(r.id,'external-approved',data,Date.now());
    requireThat(db.prepare("SELECT 1 FROM ats_events WHERE runId=? AND eventId='external-approved' AND data=?").get(r.id,data),denied,409);
  }
  return {status:'approved',approval:a};
}


// The owner's yes to the setup summary, bound to sha256 of the exact words shown.
// The first call that sees a good yes spends it (revoke), so it works one time.
// Refusals after a spend are returned, not thrown: a throw would undo the revoke.
export function setupApproval(db:DB,p:Profile,b:Body,operator:TenantContext){
  const summary=b.summary;
  requireThat(typeof summary==='string' && summary.trim() && summary.length<=20000 &&
    typeof b.campaignId==='string','Send the campaign and its setup summary.');
  const c=campaign(db,p,b.campaignId);
  const planSha256=digest(summary);
  const identity={kind:'automation_write',location_id:p.locationId,action:SETUP_APPROVAL_ACTION,object_key:c.id,plan_sha256:planSha256};
  // A "no" stays a "no" for these words. Changed words make a new request.
  const last=db.prepare(`SELECT status,decision_note FROM approval_requests WHERE tenant_id=? AND action=? AND location_id=?
    AND object_key=? AND plan_sha256=? ORDER BY created_at DESC,rowid DESC LIMIT 1`)
    .get(operator.tenantId,identity.action,identity.location_id,identity.object_key,planSha256) as
    {status:string;decision_note:string|null}|undefined;
  if(last?.status==='changes_requested')return {status:'changes_requested',planSha256,note:last.decision_note??''};
  const result=createApprovalRequest(operator,{
    ...identity,title:'Check your Ad to Text setup',
    summary:'Read the setup below. Press Approve only if all of it is right. Approving does not publish or send anything. Your yes works one time.',
    preview:{text:summary},requested_by:'Ad to Text',expires_at:new Date(Date.now()+86400000).toISOString()
  });
  const request=result.payload as Record<string,any>;
  requireThat((result.status===200||result.status===201) && request.preview?.text===summary,
    'The setup approval could not be saved or read.',409);
  if(request.status!=='approved')
    return {status:request.status,planSha256,requestId:request.request_id,reviewPath:request.path,expiresAt:request.expires_at};
  const live=getLaunchApproval(operator.tenantId,request.approval_id);
  const a=live.payload;
  const owners=[p.ownerSubject.toLowerCase(),ownerSubjectForChatId(p.ownerChatId)];
  // The exact source ref proves the button was used, not a chat reply relayed by an agent.
  const good=live.status===200 && a.active===true && a.revoked===false &&
    a.approval_id===request.approval_id && a.request_id===request.request_id &&
    a.tenant_id===operator.tenantId && a.client_identity_ref===request.decided_by &&
    a.approver===request.decided_by && owners.includes(request.decided_by) &&
    a.source_message_ref==='approval-request:'+request.request_id &&
    a.verification_class==='authenticated_platform_record' &&
    a.plan_hash==='sha256:'+planSha256 && Object.entries(identity).every(([k,v])=>a[k]===v);
  db.prepare('UPDATE launch_approvals SET revoked=1 WHERE approval_id=? AND tenant_id=?')
    .run(request.approval_id,operator.tenantId);
  if(!good)return {status:'refused',planSha256,
    note:'Only the signed-in business owner can approve this, with the Approve button in Command Center. Run this again to ask again.'};
  return {status:'approved',planSha256,campaignId:c.id,locationId:p.locationId,requestId:request.request_id,
    approvalId:a.approval_id,approvedBy:request.decided_by,approvedAt:request.decided_at,expiresAt:request.expires_at};
}

// The isolated pilot's one extra request: publish the page of the campaign it is building.
// Returns the time the request dies (with the build), or nothing to refuse. The address ties
// it to that campaign; Command Center does not see the page id until later, so the first
// page asked for on a build is its only page.
export function pilotPagePublish(db:DB,p:Profile,b:Record<string,unknown>){
  const building=(db.prepare('SELECT * FROM ats_campaign WHERE company=? AND location=? AND workspace=? AND runId IS NOT NULL')
    .all(p.companyId,p.locationId,p.workspaceId) as Campaign[]).flatMap(c=>{
      const r=run(db,c.runId);
      if(!r || r.revision!==c.revision || !['Building','Needs attention','Built'].includes(r.status) ||
         locked(db,c.id) || !jobAuthorized(p,c,r))return [];
      const job=JSON.parse(r.job);
      return job.command==='install' && job.expires>Date.now() ? [{r,job}] : [];
    });
  if(building.length!==1)return;
  const [{r,job}]=building, page=b.object_key, plan=b.plan_sha256;
  if(typeof page!=='string' || !/^[A-Za-z0-9_-]{1,64}$/.test(page) ||
     typeof plan!=='string' || !/^[a-f0-9]{64}$/.test(plan))return;
  const preview=`https://link.convertandflow.com/preview/${page}?notrack=true`;
  // The exact request of Skill 87 crm/page_evidence.py, so the owner reads only these words.
  if(!isDeepStrictEqual(b,{kind:'publish',action:'ad-to-text-page-publish',location_id:p.locationId,object_key:page,
    plan_sha256:plan,title:'Publish your Ad to Text landing page',requested_by:'Ad to Text',
    summary:`Look at the draft page first: ${preview} . Your yes is for that draft's code block, at https://${p.domain}${job.answers.path}. Publishing stops if its text has changed, or if another item, tracking code or custom CSS is found on the page; tracking code set on the whole funnel is not checked (page fingerprint ${plan.slice(0,12)}).`,
    preview:{links:[{label:'See the draft page',url:preview}]}}))return;
  const saved=JSON.parse(r.bindings).pageId;
  if(saved && saved!==page)return;
  db.prepare('INSERT OR IGNORE INTO ats_events VALUES (?,?,?,?)').run(r.id,'page-approval',page,Date.now());
  const first=db.prepare("SELECT data FROM ats_events WHERE runId=? AND eventId='page-approval'").get(r.id) as {data:string};
  if(first.data===page)return new Date(job.expires).toISOString();
}

// Only a run already selected by the owner-scoped session can get this hint.
// Never send internal approval IDs or the native graph across the portal.
export function workflowReviewHint(db:DB,p:Profile,runId:string) {
  const saved=db.prepare("SELECT data FROM ats_events WHERE runId=? AND eventId='workflow-request'")
    .get(runId) as {data:string}|undefined;
  if(!saved || !p.tenantId)return;
  const prior=JSON.parse(saved.data);
  const request=getApprovalRequest(p.tenantId,prior.id);
  if(request.status!==200 || request.payload.plan_sha256!==prior.hash ||
     request.payload.location_id!==p.locationId)return;
  switch(request.payload.status){
    case 'pending':
      return 'Review the draft in Command Center Approvals. If the build stops, choose Retry after approval.';
    case 'changes_requested':
      return 'Open Command Center Approvals to review the requested changes. Edit your campaign and submit it again.';
    case 'expired':
      return 'The draft approval expired. Review your campaign and submit it again.';
  }
}