/** One owner decision per managed draft. No machine role can decide a request. */
import {createApprovalRequest, getApprovalRequest} from '@/lib/approval-requests';
import {getLaunchApproval} from '@/lib/launch-approvals';
import {parseSavedSmsReplyTrigger} from './sms-trigger';
import {validateClaimedBranch,validateSavedActionOutput,type ClaimExpectation} from './workflow-runtime-output';
import {resolveTenantContext, type TenantContext} from '@/lib/auth/tenant-context';
import {digest, requireThat, type DB, type Profile, type Run} from './store';
import type {Body} from './jobs';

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
export function validateWorkflowRuntimeDraft(intent:any):{ok:true}|{ok:false;reason:string} {
  const draft=intent?.draft, scope=intent?.scope;
  const templates=Array.isArray(draft?.templates)?draft.templates:[];
  const ifElse=templates.find((t:any)=>t?.type==='if_else');
  const guard=templates.find((t:any)=>t?.type==='custom_webhook' && t?.attributes?.webhookResponse!==undefined);
  const expected:ClaimExpectation={campaignId:scope?.campaignId,revision:scope?.revision,...GUARD_RESPONSE_FIELDS};
  const branchCheck=validateClaimedBranch(ifElse,expected);
  if(!branchCheck.ok)return branchCheck;
  const replyCheck=validateSavedActionOutput(guard?.attributes?.webhookResponse,expected);
  if(!replyCheck.ok)return replyCheck;
  return {ok:true};
}

// Called inside the same immediate transaction as signed WRITER nonce
// consumption and the live lease, controller and plan checks.
export function workflowApproval(db:DB,p:Profile,r:Run,b:Body,operator:TenantContext) {
  const denied='Review this workflow in Command Center before installing it.';
  const job=JSON.parse(r.job);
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
    intent.translationReceipt && draft?.name===name && draft.folderId &&
    draft.allowMultiple=== (job.answers.reentry==='repeat' || (job.answers.reentry==='pilot-every-message' && p.pilotOnly===true && p.pilotEveryMessage===true && job.pilotOnly===true && job.pilotEveryMessage===true)) &&
    smsTrigger!==null && smsTrigger.bodyContainsAnyOf.length===1 && smsTrigger.bodyContainsAnyOf[0]===prefix &&
    Array.isArray(draft.templates) && draft.templates.length===6 &&
    draft.templates[3]?.type==='update_conversation_ai_status' &&
    draft.templates[3].attributes?.status==='active' &&
    draft.templates[3].attributes.assignedEmployeeId,denied,403);
  // Saved workflow runtime output (item 8): the claimed branch and the saved
  // guard reply must agree exactly with the campaign/revision being approved.
  const runtimeCheck=validateWorkflowRuntimeDraft(intent);
  requireThat(runtimeCheck.ok,denied+(runtimeCheck.ok?'':' ('+runtimeCheck.reason+')'),403);
  const hash=digest(b.intent);
  const saved=db.prepare("SELECT data FROM ats_events WHERE runId=? AND eventId='workflow-request'")
    .get(r.id) as {data:string}|undefined;
  const identity={kind:'automation_write',location_id:p.locationId,action:'workflow-create',object_key:name,plan_sha256:hash};
  const summary='Create one inactive workflow for '+offer+'. Match incoming texts to the number ending in '+
    job.number.slice(-4)+' that contain Priority Code '+prefix+'. Check permission and conversation ownership before assigning the approved AI agent. '+
    (draft.allowMultiple?'Allow eligible repeat entries.':'Allow one entry per customer.')+
    ' This approval only creates a draft. It cannot publish the workflow or send texts.';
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
  return {status:'approved',approval:a};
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