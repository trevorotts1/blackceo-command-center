import {external,responderBinding,responderMatches,requireResponder,verifyResponderBindings} from './responder-binding';
import {requireRoute,inboundIssue,heldNotice} from './receiver';
import {artSelections,variants} from './art';
import {cleanLayout,designKeys} from './custom';
import {pendingHandoffs} from './handoff';
import { randomBytes } from 'node:crypto';
import { type DB,type Profile,type Campaign,type Run,type Answers,Issue,digest,requireThat,requireNativeResponder,permitsNativeResponder,validPlan,campaign,create,run,uid,safeHttps } from './store';
import { STAGING_SCHEMA, stagingAnswersDigest, stagingCandidateWindow, signStagingAuthorization, verifyStagingAuthorization, type StagingAuthorizationFields } from './staging';
import {proof} from './board';

export type Body=Record<string,unknown>;
export const stages=['page','agent','workflow','tracking','creative','review','delivery'];
// Approval is bound to a single frozen plan. A command gets its own run and
// revision while SMS attribution continues to use the original deployment.
const commands = ['install','pause','archive','restore','resume','rollback'];
function pilotContactDigest(p:Profile){
 if(p.pilotOnly!==true)return null;
 const ids=p.pilotContactIds;
 if(!Array.isArray(ids)||!ids.length||!ids.every(id=>typeof id==='string'&&id.length>0&&id===id.trim()))return;
 return digest(JSON.stringify([...ids].sort()));
}
function planDigest(job:Body){
 return digest(JSON.stringify([
  job.version,job.tenantId,job.commandOrigin,job.companyId,job.workspaceId,job.locationId,job.installationId,job.permissionRevision,
  job.ownerRef,job.controller,job.campaignId,job.runId,job.revision,job.commandRevision,
  job.command,job.commandAt,job.sourceRunId,job.prefix,job.number,job.goal,job.publicBase,
  job.pilotOnly,...(job.pilotOnly===true?[job.pilotContactDigest]:[]),...(job.pilotEveryMessage===true?[true]:[]),job.visitScope,job.requireRegisteredVisit,job.answers,job.approvals,
  job.capCents,job.approvedAt,job.originalExpiry??job.expires,job.bindings,
  ...(Object.hasOwn(job,'conversationResponder')?[job.conversationResponder,job.responderDigest]:[]),
  ...(Object.hasOwn(job,'bots')?[job.bots]:[])
 ]));
}

export function jobAuthorized(p:Profile,c:Campaign,r:Run):boolean{
 const job=JSON.parse(r.job);
 return !!(p.enabled===true && p.permissionRevision && p.installationId && p.commandOrigin && p.tenantId &&
  c.company===p.companyId && c.workspace===p.workspaceId && c.location===p.locationId &&
  r.campaign===c.id && job?.version==='ad-to-text.v1' && commands.includes(job.command) &&
  job.companyId===c.company && job.locationId===c.location && job.workspaceId===c.workspace &&
  job.campaignId===c.id && job.prefix===c.prefix && job.runId===r.id &&
  Number.isSafeInteger(job.revision) && job.revision>0 && job.revision<=r.revision &&
  (job.command==='install'?job.revision===r.revision:job.commandRevision===r.revision) &&
  job.tenantId===p.tenantId && job.commandOrigin===p.commandOrigin && job.installationId===p.installationId && job.permissionRevision===p.permissionRevision &&
  job.ownerRef===digest(p.ownerSubject) && job.controller===job.ownerRef &&
  job.pilotOnly===(p.pilotOnly===true) &&
  (job.answers?.reentry!=='pilot-every-message' || (p.pilotOnly===true && p.pilotEveryMessage===true && p.pilotContactIds?.length===1 && job.pilotEveryMessage===true)) &&
  (!job.pilotOnly||(typeof job.pilotContactDigest==='string'&&job.pilotContactDigest===pilotContactDigest(p))) &&
  job.publicBase===p.publicBase &&
  job.number===job.answers?.line && p.lines.includes(job.number) && job.answers?.domain===p.domain &&
  job.goal===job.answers?.goal && (job.goal!=='book'||p.calendars.some(item=>
    item.id===job.answers.calendarId && item.url===job.answers.bookingLink)) &&
  job.requireRegisteredVisit===true && ['plan','crmWrites','publish'].every(k=>job.approvals?.[k]===true) &&
  (external(job.conversationResponder)
    ? job.approvals.nativeTranslation===false && typeof job.responderDigest==='string' && /^[a-f0-9]{64}$/.test(job.responderDigest)
    : job.approvals.nativeTranslation===true && !Object.hasOwn(job,'conversationResponder') && !Object.hasOwn(job,'responderDigest')) &&
  job.planDigest===planDigest(job));
}

function linked(db:DB,c:Campaign,id:string|null){
 if(!id)return;
 const r=run(db,id);
 requireThat(r && r.campaign===c.id && (id!==c.runId||r.revision===c.revision),'This installation is unavailable.',409);
 return r;
}

// A refreshed adoption keeps the run and transfer IDs. Historical pause and
// deployment receipts must remain intact without authorizing the new attempt.
function adoptionSuffix(r:Run){
 const job=JSON.parse(r.job);
 return job.command==='install'&&job.adoptionCycle?':'+job.adoptionCycle:'';
}
function ownerPaused(db:DB,r:Run){
 return db.prepare('SELECT 1 FROM ats_events WHERE runId=? AND eventId=?').get(r.id,'owner-paused'+adoptionSuffix(r));
}
export function gateKey(r:Run,name:string){
 // A recovery snapshot records resources. Only deployment decisions are gates.
 const prefix=name==='pause-target'?'snapshot:':'gate:';
 return prefix+(JSON.parse(r.bindings).transferId||'')+adoptionSuffix(r)+':'+name;
}

// workflowApproval binds the immutable owner decision to this exact draft.
// Re-read the revocable grant in the same transaction as each activation step.
export function requireManagedApproval(db:DB,p:Profile,r:Run,job:Body){
 if(job.command!=='install'||!external(job.conversationResponder))return;
 const grant=db.prepare(`SELECT a.expires_at FROM ats_events e
   JOIN ats_events w ON w.runId=e.runId AND w.eventId='workflow-request'
    AND json_extract(w.data,'$.hash')=json_extract(e.data,'$.hash')
   JOIN launch_approvals a ON a.approval_id=json_extract(e.data,'$.approvalId') AND a.approval_id<>''
    AND a.plan_hash='sha256:'||json_extract(w.data,'$.hash')
   WHERE e.runId=? AND e.eventId='external-approved' AND json_extract(e.data,'$.responderDigest')=?
    AND a.tenant_id=? AND a.client_identity_ref=? AND a.kind='automation_write' AND a.revoked=0`)
   .get(r.id,job.responderDigest,p.tenantId,p.ownerSubject) as {expires_at:string}|undefined;
 requireThat(grant && Date.parse(grant.expires_at)>Date.now(),'Review the managed workflow before activation.',409);
}

function requireWorkflowDriver(bindings:Body){
 // Older deployments have no driver. Never infer one from the API alone.
 requireThat(!Object.hasOwn(bindings,'workflowDriver') ||
  (bindings.workflowApi==='managed' && bindings.workflowDriver==='skill44-draft'),
  'Reconcile the saved workflow connection.',409);
}

export function bindingDigest(bindings:Body){
 requireWorkflowDriver(bindings);
 const mode=bindings.conversationResponder;
 if(Object.hasOwn(bindings,'conversationResponder')){
  requireThat(external(mode)&&typeof bindings.responderDigest==='string'&&/^[a-f0-9]{64}$/.test(bindings.responderDigest),'Confirm the saved responder.',409);
  verifyResponderBindings(bindings,bindings);
 }
 const keys=['funnelId','funnelFolderId','pageId','stepId',...(external(mode)?['conversationResponder','responderDigest']:['agentId']),'workflowId','url',
  'pageContentDigest','workflowDigest','skill44Receipt'];
 // Preserve the original gate digest for installations without a driver.
 if(Object.hasOwn(bindings,'workflowDriver'))keys.push('workflowApi','workflowDriver');
 const values=keys.map(k=>bindings[k]);
 requireThat(values.every(v=>typeof v==='string' && v.trim().length>0),'Confirm all saved resources first.',409);
 return digest(JSON.stringify(values));
}

// Folder roots may be shared. A page, workflow, or assigned responder
// must not be adopted from a different campaign in the same CRM account.
export function requireOwnedResources(db:DB,c:Campaign,bindings:Body){
 for(const key of ['funnelId','stepId','pageId','agentId','workflowId']){
  const resource=bindings[key];
  if(resource===undefined)continue;
  requireThat(typeof resource==='string' && resource.length>0 && resource.length<=256,
    'Invalid resource reference.',409);
  const foreign=db.prepare(`SELECT 1 FROM ats_run r JOIN ats_campaign other ON other.id=r.campaign
    WHERE other.location=? AND other.id<>? AND json_extract(r.bindings,?)=? LIMIT 1`)
    .get(c.location,c.id,'$.'+key,bindings[key]);
  requireThat(!foreign,'A saved resource belongs to another campaign.',409);
 }
}

function view(c:Campaign){
 return {id:c.id,revision:c.revision,step:c.step,answers:JSON.parse(c.answers),status:c.status,prefix:c.prefix,runId:c.runId||undefined};
}
// What HighLevel may still be doing after a stop (see the pauseState report in progress()).
const HELD:Record<string,string>={
 hand_unpublished:'The automation is no longer published in HighLevel. Replies from Ad to Text are stopped. Press Pause to switch the assistant off. The landing page may still be up: unpublish it by hand in the page editor.',
 bot_off_page_up:'Replies from Ad to Text are stopped, the assistant is off and the automation is unpublished in HighLevel. The page is still up: unpublish it by hand in the page editor.',
 not_told:"Replies from Ad to Text are stopped. HighLevel has not been told yet, so the assistant may still be on there and people already in the campaign may still get replies until it's switched off. Press Pause again. Switch the bot off and unpublish the automation there by hand.",
 bot_unknown:"Replies from Ad to Text are stopped. The assistant may still be on in HighLevel; people already in the campaign may still get replies until it's switched off there. Press Pause again. Switch the bot off and unpublish the automation there by hand.",
 not_stopped:"Replies from Ad to Text are stopped. The assistant is still on in HighLevel; people already in the campaign may still get replies until it's switched off there. Switch the bot off and unpublish the automation there by hand now. The page may still be up: unpublish it in the page editor.",
 bot_off_published:'Replies from Ad to Text are stopped and the assistant is off in HighLevel. The automation is still published there; unpublish it by hand. The page may still be up: unpublish it in the page editor.',
 // Followed by the names of the assistants that were not read back off.
 bots_on:'Replies from Ad to Text are stopped. Not every assistant for this campaign could be shown off in HighLevel, so people already in the campaign may still get replies. Switch off each one named here and unpublish the automation there by hand now. The page may still be up: unpublish it in the page editor. Could not be shown off:',
};
// Why a build stopped, as the worker's fixed codes (87-ad-to-text-system/worker.py STOP_CODES). Only a
// listed code is shown; anything else gets the generic line, and no worker text ever reaches the screen.
export const STOP_SENTENCES:Record<string,string>={
 'page-approval-needed':'Approve “Publish your Ad to Text landing page” in Command Center Approvals (if it is not listed, ask your assistant for it), ask your assistant to confirm your approval, then press Retry build within 60 minutes.',
 'automation-publish-needed':'In Convert and Flow, turn on the automation’s Publish switch, then press Retry build.',
 'page-publish-needed':'In Convert and Flow, press Publish in the landing page editor (change no domain), then press Retry build; if it stops here again, do not press Publish twice.',
 'guard-key-needed':'In Convert and Flow, open the automation’s safety check step, set Authorization to Bearer Token with the saved key, press Save, then press Retry build.',
 'older-draft-edit-needed':'Press Edit campaign and submit again, then approve the new draft.',
 'creative-pictures-needed':'Press Edit campaign, untick paid creative generation if it is ticked, add four pictures under Use your own ad images (two tall 1080 × 1920, two square 1080 × 1080), then press Build & Publish and approve again.',
 'creative-approval-needed':'Ask your assistant to finish adding your approved pictures, then press Retry build; leave the campaign as it is so your approval stays good.',
};
// Read back by the worker as bot off and automation unpublished. Only these clear the notice.
const CONFIRMED_OFF=['off','bot_off_unfinished'];
function stopData(db:DB,campaignId:string):{hold:string;which?:string}|undefined{
 const row=db.prepare("SELECT e.data FROM ats_events e JOIN ats_run r ON r.id=e.runId WHERE r.campaign=? AND e.eventId='owner-stop'")
  .get(campaignId) as {data:string}|undefined;
 return row&&JSON.parse(row.data);
}
function stopNote(db:DB,campaignId:string){return stopData(db,campaignId)?.hold;}
function setStopNote(db:DB,campaignId:string,runId:string,hold?:string,which?:string){
 db.prepare("DELETE FROM ats_events WHERE eventId='owner-stop' AND runId IN (SELECT id FROM ats_run WHERE campaign=?)").run(campaignId);
 if(hold)db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(runId,'owner-stop',JSON.stringify({hold,which}),Date.now());
}
export function handUnpublished(db:DB,campaignId:string,runId:string){setStopNote(db,campaignId,runId,'hand_unpublished');}
// The box switches HighLevel on after its receipt, whether or not the publish ever finishes.
export function switchingOn(db:DB,campaignId:string,runId:string){
 if(stopNote(db,campaignId))setStopNote(db,campaignId,runId,'bot_unknown');
}
// When the automation was last proven published: the publish read-back, then the box's status reads.
export function automationChecked(db:DB,runId:string){
 db.prepare("INSERT OR REPLACE INTO ats_events VALUES(?,'automation-checked','{}',?)").run(runId,Date.now());
}
// Contacts the assistant still answers. An update that ended unpublished clears live but keeps them.
function contactsHeld(db:DB,campaignId:string){
 return !!db.prepare("SELECT 1 FROM ats_owner WHERE campaign=? AND owner IN ('native_ghl','openclaw_inbound')").get(campaignId);
}
// Ends every reply this service sends or hands over. It never asks HighLevel.
function stopReplies(db:DB,c:Campaign,runId:string){
 db.prepare('UPDATE ats_campaign SET live=NULL WHERE id=?').run(c.id);
 db.prepare("UPDATE ats_owner SET owner='human',acquired=? WHERE campaign=? AND owner IN ('native_ghl','openclaw_inbound')").run(Date.now(),c.id);
 if((stopNote(db,c.id)??'not_told')==='not_told')setStopNote(db,c.id,runId,'bot_unknown');
}
// A Draft made by Edit serves and links no run; its notice hangs on the campaign's newest one.
function noteRun(db:DB,c:Campaign,r:Run|undefined){
 return c.live||r?.id||(db.prepare('SELECT id FROM ats_run WHERE campaign=? ORDER BY revision DESC LIMIT 1').get(c.id) as {id:string}).id;
}
// The same stop, also taking the current run away from any installer so it cannot open again.
function stopRun(db:DB,c:Campaign,r:Run|undefined,issue:string){
 stopReplies(db,c,noteRun(db,c,r));
 if(r){
  db.prepare("UPDATE ats_run SET status='Needs attention',dirty=1,fence=NULL,issue=?,updated=? WHERE id=?").run(issue,Date.now(),r.id);
  db.prepare('INSERT OR IGNORE INTO ats_events VALUES(?,?,?,?)').run(r.id,'owner-paused'+adoptionSuffix(r),'{}',Date.now());
 }
 db.prepare("UPDATE ats_campaign SET status='Needs attention' WHERE id=?").run(c.id);
}

export function list(db:DB,p:Profile,id:string|null,csrf:string){
 const rows=db.prepare('SELECT * FROM ats_campaign WHERE company=? AND location=? AND workspace=? ORDER BY updated DESC')
 .all(p.companyId,p.locationId,p.workspaceId) as Campaign[];
 const c=id?campaign(db,p,id):rows[0]||create(db,p);
 if(!rows.length)rows.push(c);
 const r=linked(db,c,c.runId);
 const live=linked(db,c,c.live);
 const liveJob=live&&JSON.parse(live.job);
 const note=c.live?undefined:stopData(db,c.id),notice=note&&HELD[note.hold]+(note.which?' '+note.which+'.':'');
 return {companyId:p.companyId,userId:digest(p.ownerSubject),workspaceId:p.workspaceId,locationId:p.locationId,companyName:p.companyName,
  locationName:p.locationName,requiresNativeTranslation:permitsNativeResponder(p),pilotEveryMessage:p.pilotOnly===true && p.pilotEveryMessage===true,boardUrl:'/tasks/all',csrf,lines:p.lines,domain:p.domain,calendars:p.calendars,guideBase:p.guideBase,
  ...proof(db,c.live),mayBeOn:!c.live&&!!armedRun(db,c),
  campaigns:rows.map(x=>({id:x.id,revision:x.revision,status:['Published','Verified'].includes(x.status)&&proof(db,x.live).notChecked?'Not checked':x.status,name:JSON.parse(x.answers).offer||'New campaign'})),
  liveRevision:liveJob?.revision,contactsHeld:contactsHeld(db,c.id),heldNotice:heldNotice(db,p),inboundIssue:liveJob ? inboundIssue(db,p,c.id,liveJob.revision) : undefined,handoffs:pendingHandoffs(db,c),draft:view(c),run:r&&(notice||jobAuthorized(p,c,r))?{held:!!notice,id:r.id,planDigest:JSON.parse(r.job).planDigest,status:r.status,stages:JSON.parse(r.stages),issue:notice?[notice,r.issue].filter(Boolean).join(' '):r.issue,kit:r.status==='Verified'&&c.status==='Verified'&&c.live===r.id?JSON.parse(r.kit):undefined}
   :notice?{held:true,id:'',planDigest:'',status:c.status,stages:{},issue:notice,kit:undefined}:undefined};
}
export function strings(raw:unknown):Answers{
 requireThat(raw && typeof raw==='object' && !Array.isArray(raw) && Object.keys(raw).length<100,'Please shorten your answers.');
 const entries=Object.entries(raw);
 for(const [k,v] of entries)requireThat(/^[a-zA-Z][a-zA-Z0-9]{0,60}$/.test(k)&& !['constructor','prototype'].includes(k)&&typeof v==='string'&&v.length<=5000,'Please enter plain text.');
 return Object.fromEntries(entries) as Answers;
}
export function draft(db:DB,c:Campaign,b:Body){
 requireThat(c.status==='Draft' && c.revision===b.revision,'A newer version is saved. Reopen it before continuing.',409);
 // Draft edits cannot add, change, or remove the server-selected renderer.
 const raw=b.answers;
 const editable=raw && typeof raw==='object'&&!Array.isArray(raw)
   ? Object.fromEntries(Object.entries(raw).filter(([key])=>key!=='namePolicyVersion')) : raw;
 const a=strings(editable);
 const saved=JSON.parse(c.answers) as Answers;
 if(Object.hasOwn(saved,'namePolicyVersion'))a.namePolicyVersion=saved.namePolicyVersion;
 artSelections(db,c.id,a);
 requireThat(Number.isInteger(b.step)&&Number(b.step)>=0&&Number(b.step)<=10,'Choose a question.');
 if(a.assetId)requireThat(db.prepare('SELECT 1 FROM ats_asset a JOIN ats_asset_purpose m ON a.id=m.asset WHERE a.campaign=? AND a.id=? AND m.purpose=?').get(c.id,a.assetId,a.style==='custom'?'mockup':'photo'),'Select your own image for this layout.');
 const updated=db.prepare("UPDATE ats_campaign SET answers=?,revision=revision+1,step=?,updated=? WHERE id=? AND company=? AND location=? AND workspace=? AND revision=? AND status='Draft'")
  .run(JSON.stringify(a),b.step,Date.now(),c.id,c.company,c.location,c.workspace,c.revision);
 requireThat(updated.changes===1,'Reopen your latest draft.',409);
 return {draft:view({...c,answers:JSON.stringify(a),step:Number(b.step),revision:c.revision+1})};
}
function installationBindings(db:DB,c:Campaign,p:Profile,a:Answers,cmd='install',original?:Run):Body{
 const previous=original||linked(db,c,c.live)||(cmd==='install'
  ?db.prepare('SELECT * FROM ats_run WHERE campaign=? ORDER BY revision DESC LIMIT 1').get(c.id) as Run|undefined
  :undefined);
 if(previous){
  // Only a newly approved installation can carry forward old identities
  // after a permission refresh. Never renew the previous worker's grant.
  if(cmd==='install'||cmd==='resume')requireResponder(p,JSON.parse(previous.job));
  const priorGrant=JSON.parse(previous.job).permissionRevision;
  const authority=original?p:{...p,permissionRevision:priorGrant};
  requireThat(jobAuthorized(authority,c,previous),'The saved installation requires a new account review.',409);
 }
 // Only durable resource identifiers can carry forward to a new installation.
 // A transfer, page approval, saved HTML or published flag never carries over.
 const previousBindings=previous?JSON.parse(previous.bindings):{};
 requireWorkflowDriver(previousBindings);
 const inherited=Object.fromEntries(['funnelId','funnelFolderId','mediaFolderId','workflowFolderId','stepId','pageId','agentId','workflowId','workflowDigest','workflowApi','workflowDriver','agentName','responderDigest','conversationResponder']
  .filter(k=>typeof previousBindings[k]==='string').map(k=>[k,previousBindings[k]]));
 if(!original && cmd==='install' && previous && inherited.workflowId){
  const source=JSON.parse(previous.job);
  // A template swap changes the page, never the workflow or responder identity.
  // Keep the source revision inside the plan digest, outside editable answers.
  if(['style','assetId','quote','attribution','quoteRights',...designKeys].some(key=>source.answers[key]!==a[key])){
   requireThat(!c.live && ['Paused','Built'].includes(previous.status) && previousBindings.published===false,
    'Pause the current campaign and confirm the hold before changing its template.',409);
   requireThat(source.number===a.line && source.goal===a.goal && source.answers.offer===a.offer &&
    source.answers.reentry===a.reentry && inherited.workflowFolderId && inherited.workflowApi &&
    inherited.workflowDigest && inherited.responderDigest && source.revision<c.revision,
    'Reconcile the saved workflow before changing its template.',409);
   return {...inherited,templateSourceRevision:source.revision};
  }
  requireThat(!(previous.status==='Needs attention' && source.bindings?.templateSourceRevision),
    'Reconcile the paused template change before starting another installation.',409);
 }
 return inherited;
}

export function requireTemplateBinding(job:Body,bindings:Body,final=false){
 const old=job.bindings as Body;
 if(job.command!=='install'||!old?.templateSourceRevision)return;
 requireThat(['workflowId','workflowFolderId','workflowApi','workflowDriver','conversationResponder','responderDigest','agentId']
    .every(k=>old[k]===bindings[k]) && (!final || (bindings.workflowDigest && bindings.workflowDigest!==old.workflowDigest)),
    'The existing responder and workflow must match this template change.',409);
}
function enqueue(db:DB,c:Campaign,p:Profile,body:Body,cmd='install',original?:Run){
 const now=Date.now(),id=uid(),a=JSON.parse(c.answers) as Answers;
 requireThat(p.enabled===true && p.permissionRevision && p.installationId && p.commandOrigin && p.tenantId &&
  c.company===p.companyId && c.workspace===p.workspaceId && c.location===p.locationId,'Reconnect this workspace.',403);
 const pilotDigest=pilotContactDigest(p);
 requireThat(pilotDigest!==undefined,'Choose approved pilot contacts first.',403);
 // Edit clears runId and may leave live cleared (Paused/Built/Needs attention).
 // A following install still inherits the campaign's current durable bindings
 // from its latest run instead of starting resource-empty and duplicating them.
 const orig=original && JSON.parse(original.job);
 const inherited=installationBindings(db,c,p,a,cmd,original);
 const job=orig?{...orig,commandRevision:c.revision,sourceRunId:original!.id,bindings:JSON.parse(original!.bindings)}:{
  version:'ad-to-text.v1',tenantId:p.tenantId,commandOrigin:p.commandOrigin,installationId:p.installationId,permissionRevision:p.permissionRevision,pilotOnly:p.pilotOnly===true,companyName:p.companyName,companyId:p.companyId,workspaceId:p.workspaceId,locationId:p.locationId,campaignId:c.id,revision:c.revision,
  prefix:c.prefix,goal:a.goal,number:a.line,answers:a,publicBase:p.publicBase,visitScope:randomBytes(24).toString('hex'),
  approvals:body.approvals,capCents:body.capCents,requireRegisteredVisit:true,approvedAt:now,expires:now+86400000,
  ownerRef:digest(p.ownerSubject),bindings:inherited
 };
 if(cmd==='rollback' && c.runId){
  // The same workflow can now hold a newer paused graph. Pin that graph too.
  const held=run(db,c.runId);
  requireThat(held && held.status==='Paused' && jobAuthorized(p,c,held),'Reconcile the paused revision before restoring.',409);
  const from=JSON.parse(held.bindings);
  if(from.workflowId===job.bindings.workflowId && from.workflowDigest!==job.bindings.workflowDigest){
   requireThat(from.published===false && from.workflowDigest && from.workflowFolderId===job.bindings.workflowFolderId &&
     from.workflowDriver===job.bindings.workflowDriver && from.workflowApi===job.bindings.workflowApi &&
     from.responderDigest===job.bindings.responderDigest && from.agentId===job.bindings.agentId,
     'Reconcile the paused workflow before restoring.',409);
   job.bindings.rollbackHeldDigest=from.workflowDigest;
  }
 }
 if(pilotDigest)job.pilotContactDigest=pilotDigest;
 if(!orig)Object.assign(job,responderBinding(p));
 if(a.reentry==='pilot-every-message' && p.pilotOnly===true && p.pilotEveryMessage===true)job.pilotEveryMessage=true;
 job.command=cmd;job.runId=id;job.controller=digest(p.ownerSubject);job.commandAt=now;
 delete job.bindings.pageTaskId;
 // A Pause names every bot still on, old and new; the one in its bindings holds the contacts.
 delete job.bots;
 if(cmd==='pause'){
  const bots=[...new Set([job.bindings.agentId,...armedBots(db,c).keys()].filter(Boolean))];
  if(bots.length)job.bots=bots;
 }
 job.planDigest=planDigest(job);
 const initial=original?JSON.parse(original.stages):Object.fromEntries(stages.map(s=>[s,'waiting']));
 if(original)Object.assign(initial,{workflow:'waiting',review:'waiting',delivery:'waiting'});
 db.prepare(`INSERT INTO ats_run(id,campaign,revision,status,job,stages,bindings,kit,updated)
 VALUES(?,?,?,'Building',?,?,?,?,?)`).run(id,c.id,c.revision,JSON.stringify(job),JSON.stringify(initial),JSON.stringify(job.bindings),original?.kit||'[]',now);
 db.prepare("UPDATE ats_campaign SET revision=?,status='Building',runId=?,updated=? WHERE id=?").run(c.revision,id,now,c.id);
 return {campaignId:c.id,runId:id};
}
export function locked(db:DB,id:string){
 return !!db.prepare("SELECT 1 FROM ats_transfer WHERE campaign=? AND state IN ('open','reconcile','reviewed')").get(id);
}
export function prepareSubmission(db:DB,c:Campaign,p:Profile,b:Body){
 const a:Answers=JSON.parse(c.answers);
 const fixed=['conversationResponder','responderDigest'];
 requireThat(!fixed.some(key=>Object.hasOwn(b,key)||Object.hasOwn(a,key)||Object.hasOwn(p.prefill||{},key)),
  'Keep the existing conversation responder.',403);
 if(a.voice?.toLowerCase()!=='custom')delete a.custom;
 if(a.style!=='8'){delete a.quote;delete a.attribution;delete a.quoteRights;}
 if(!['3','6','7','custom'].includes(a.style))delete a.assetId;
 cleanLayout(a);
 validPlan(p,a);
 if(a.assetId)requireThat(db.prepare('SELECT 1 FROM ats_asset a JOIN ats_asset_purpose m ON a.id=m.asset WHERE a.campaign=? AND a.id=? AND m.purpose=?').get(c.id,a.assetId,a.style==='custom'?'mockup':'photo'),'Select your own image.');
 delete a.assetUrl;
 const auth=b.approvals as Record<string,boolean>;
 // An old pre-activation profile can preview an explicitly approved plan.
 // It cannot be installed until the signed active profile matches that plan.
 const nativeTranslation=permitsNativeResponder(p)||(!Object.hasOwn(p,'conversationResponder')&&auth?.nativeTranslation===true);
 requireThat(auth && ['plan','crmWrites','publish'].every(k=>auth[k]===true)&&auth.nativeTranslation===nativeTranslation,'Review all requested actions first.',403);
 const cap=b.capCents;
 requireThat(typeof cap==='number'&&Number.isSafeInteger(cap)&&cap>=0&&cap<=10000000&&(!cap||auth.paidGeneration===true),'Choose a spending limit.');
 for(const key of ['calendarId','bookingLink','question','qualifyingAnswer','crmField','qualifyPositiveValues','qualifyDisqualifyingValues','stage','price','terms','nextStep','destination','paymentSource','successEvent']){
  const goals:Record<string,string[]>={book:['calendarId','bookingLink'],qualify:['question','qualifyingAnswer','crmField','qualifyPositiveValues','qualifyDisqualifyingValues','stage','nextStep'],guide:['price','nextStep','destination'],close:['price','terms','destination','paymentSource','successEvent']};
  if(!goals[a.goal].includes(key))delete a[key];
 }
 const collision=db.prepare("SELECT 1 FROM ats_run r JOIN ats_campaign c ON c.id=r.campaign WHERE c.id<>? AND lower(json_extract(r.job,'$.answers.domain'))=lower(?) AND (r.id=c.live OR c.runId=r.id) AND lower(json_extract(r.job,'$.answers.path'))=lower(?)").get(c.id,p.domain,a.path);
 requireThat(!collision,'Another campaign uses this page address.',409);
 const count=artSelections(db,c.id,a);
 requireThat(!count||(count===4&&auth.suppliedArt===true&&auth.paidGeneration!==true&&cap===0),'Approve all four uploaded images with paid generation off.');
 const approvals={plan:true,suppliedArt:count===4,approvedLayout:a.style==='custom'&&auth.plan===true,nativeTranslation,crmWrites:true,publish:true,paidGeneration:auth.paidGeneration===true};
 return {a,approvals,capCents:cap};
}
export type StagingView={schema:string;stagingId:string;campaignId:string;revision:number;state:string;reservedRunId:string;visitScope:string;planDigest:string;fragmentDigest:string;answersDigest:string;createdAt:number;expiresAt:number;candidatePointerRef:string;candidateGrantSha256:string;candidateExpiresAt:number;stagingAuthorizationRef:string;stagingAuthorizationSignature:string};
function stagingView(row:any):StagingView{
 return {schema:STAGING_SCHEMA,stagingId:row.stagingId,campaignId:row.campaign,revision:row.revision,state:row.state,reservedRunId:row.reservedRunId,visitScope:row.visitScope,planDigest:row.planDigest,fragmentDigest:row.fragmentDigest,answersDigest:row.answersDigest,createdAt:row.createdAt,expiresAt:row.expiresAt,candidatePointerRef:row.candidatePointerRef,candidateGrantSha256:row.candidateGrantSha256,candidateExpiresAt:row.candidateExpiresAt,stagingAuthorizationRef:row.stagingAuthorizationRef,stagingAuthorizationSignature:row.stagingAuthorizationSignature};
}
function stagingAuthFields(row:any):StagingAuthorizationFields{
 return {stagingId:row.stagingId,campaignId:row.campaign,revision:row.revision,installationId:row.installationId,permissionRevision:row.permissionRevision,ownerRef:row.ownerRef,ownerSessionSubject:row.ownerSessionSubject,answersDigest:row.answersDigest,reservedRunId:row.reservedRunId,visitScope:row.visitScope,planDigest:row.planDigest,fragmentDigest:row.fragmentDigest,candidatePointerRef:row.candidatePointerRef,candidateGrantSha256:row.candidateGrantSha256,candidateExpiresAt:row.candidateExpiresAt,createdAt:row.createdAt,expiresAt:row.expiresAt};
}
// Pre-activation owner-authorized staging: no ats_run, no ats_visit, no lease, no gate.
export async function stageSubmission(db:DB,p:Profile,c:Campaign,b:Body,owner:{subject:string},fragment:string|((job:Body)=>Promise<string>),now=Date.now()){
 c=campaign(db,p,c.id);
 requireThat(c.revision===b.revision&&c.status==='Draft'&&!locked(db,c.id),'Reopen the current draft.',409);
 const window=stagingCandidateWindow(process.env,now);
 const prepared=prepareSubmission(db,c,p,b);
 const ownerRef=digest(p.ownerSubject), answersDigest=stagingAnswersDigest(prepared.a);
 const existing=db.prepare("SELECT * FROM ats_stage WHERE campaign=? AND revision=? AND state='staged' ORDER BY createdAt DESC LIMIT 1").get(c.id,c.revision) as any;
 if(existing){
  if(existing.state==='consumed')throw new Issue('staging_already_consumed',409);
  const same=existing.ownerRef===ownerRef&&existing.ownerSessionSubject===owner.subject&&existing.answersDigest===answersDigest&&existing.approvals===JSON.stringify(prepared.approvals)&&existing.capCents===prepared.capCents&&existing.candidatePointerRef===window.candidatePointerRef&&existing.candidateGrantSha256===window.candidateGrantSha256&&existing.candidateExpiresAt===window.candidateExpiresAt&&existing.permissionRevision===p.permissionRevision&&existing.installationId===p.installationId;
  const prior=JSON.parse(existing.job);
  const legacyView=!Object.hasOwn(p,'conversationResponder')&&!Object.hasOwn(prior,'conversationResponder');
  if(same&&(legacyView||responderMatches(p,prior)))return {stage:stagingView(existing),created:false};
  throw new Issue('staging_conflict',409);
 }
 const stagingId=uid(),reservedRunId=uid(),visitScope=randomBytes(24).toString('hex');
 const createdAt=now,expiresAt=Math.min(now+86400000,window.candidateExpiresAt*1000);
 const pilotDigest=pilotContactDigest(p);
 requireThat(pilotDigest!==undefined,'Choose approved pilot contacts first.',403);
 const job:Body={version:'ad-to-text.v1',tenantId:p.tenantId,commandOrigin:p.commandOrigin,installationId:p.installationId,permissionRevision:p.permissionRevision,pilotOnly:p.pilotOnly===true,companyName:p.companyName,companyId:p.companyId,workspaceId:p.workspaceId,locationId:p.locationId,campaignId:c.id,revision:c.revision,prefix:c.prefix,goal:prepared.a.goal,number:prepared.a.line,answers:prepared.a,publicBase:p.publicBase,visitScope,approvals:prepared.approvals,capCents:prepared.capCents,requireRegisteredVisit:true,approvedAt:createdAt,expires:expiresAt,ownerRef,bindings:installationBindings(db,c,p,prepared.a)};
 if(pilotDigest)job.pilotContactDigest=pilotDigest;
 Object.assign(job,responderBinding(p));
 if(prepared.a.reentry==='pilot-every-message'&&p.pilotOnly===true&&p.pilotEveryMessage===true)job.pilotEveryMessage=true;
 job.command='install';job.runId=reservedRunId;job.controller=digest(p.ownerSubject);job.commandAt=createdAt;
 job.planDigest=planDigest(job);
 const fragmentText=typeof fragment==='function'?await fragment(job):fragment;
 requireThat(typeof fragmentText==='string'&&fragmentText.length>0,'The page fragment is required.',409);
 const fragmentDigest=digest(JSON.stringify(fragmentText));
 const fields:StagingAuthorizationFields={stagingId,campaignId:c.id,revision:c.revision,installationId:p.installationId,permissionRevision:p.permissionRevision!,ownerRef,ownerSessionSubject:owner.subject,answersDigest,reservedRunId,visitScope,planDigest:String(job.planDigest),fragmentDigest,candidatePointerRef:window.candidatePointerRef,candidateGrantSha256:window.candidateGrantSha256,candidateExpiresAt:window.candidateExpiresAt,createdAt,expiresAt};
 const signed=signStagingAuthorization(fields);
 const row:any={stagingId,campaign:c.id,revision:c.revision,state:'staged',reservedRunId,visitScope,planDigest:job.planDigest,fragmentDigest,answersDigest,job:JSON.stringify(job),fragment:fragmentText,approvals:JSON.stringify(prepared.approvals),capCents:prepared.capCents,installationId:p.installationId,permissionRevision:p.permissionRevision,ownerRef,ownerSessionSubject:owner.subject,candidatePointerRef:window.candidatePointerRef,candidateGrantSha256:window.candidateGrantSha256,candidateExpiresAt:window.candidateExpiresAt,createdAt,expiresAt,stagingAuthorizationRef:signed.ref,stagingAuthorizationSignature:signed.signature};
 db.prepare('INSERT INTO ats_stage (campaign,revision,stagingId,state,reservedRunId,visitScope,planDigest,fragmentDigest,answersDigest,job,fragment,approvals,capCents,installationId,permissionRevision,ownerRef,ownerSessionSubject,candidatePointerRef,candidateGrantSha256,candidateExpiresAt,createdAt,expiresAt,stagingAuthorizationRef,stagingAuthorizationSignature) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(row.campaign,row.revision,row.stagingId,row.state,row.reservedRunId,row.visitScope,row.planDigest,row.fragmentDigest,row.answersDigest,row.job,row.fragment,row.approvals,row.capCents,row.installationId,row.permissionRevision,row.ownerRef,row.ownerSessionSubject,row.candidatePointerRef,row.candidateGrantSha256,row.candidateExpiresAt,row.createdAt,row.expiresAt,row.stagingAuthorizationRef,row.stagingAuthorizationSignature);
 return {stage:stagingView(row),created:true};
}
export function abandonStaging(db:DB,p:Profile,c:Campaign,b:{revision:number},actor:{subject:string}){
 const row=db.prepare("SELECT * FROM ats_stage WHERE campaign=? AND revision=? AND state='staged' ORDER BY createdAt DESC LIMIT 1").get(c.id,b.revision) as any;
 if(!row){
  const latest=db.prepare('SELECT * FROM ats_stage WHERE campaign=? AND revision=? ORDER BY createdAt DESC LIMIT 1').get(c.id,b.revision) as any;
  if(latest?.state==='consumed')throw new Issue('staging_already_consumed',409);
  if(latest?.state==='abandoned')return {campaignId:c.id,revision:b.revision,abandoned:true,state:'abandoned',stagingId:latest.stagingId,abandonedAt:latest.abandonedAt,abandonedBy:latest.abandonedBy,alreadyAbandoned:true};
  throw new Issue('staging_not_found',404);
 }
 const abandonedAt=Date.now();
 const changed=db.prepare("UPDATE ats_stage SET state='abandoned',abandonedAt=?,abandonedBy=? WHERE stagingId=? AND state='staged'").run(abandonedAt,actor.subject,row.stagingId);
 requireThat(Number(changed.changes)===1,'Review the staged plan again.',409);
 return {campaignId:c.id,revision:b.revision,abandoned:true,state:'abandoned',stagingId:row.stagingId,abandonedAt,abandonedBy:actor.subject};
}
function consumeStagingSubmission(db:DB,c:Campaign,p:Profile,prepared:{a:Answers;approvals:Body;capCents:number},row:any,now:number){
 const window=stagingCandidateWindow(process.env,now);
 requireThat(row.state==='staged','Reopen the current draft.',409);
 requireThat(row.campaign===c.id&&row.revision===c.revision,'Review the staged plan again.',409);
 requireThat(row.candidatePointerRef===window.candidatePointerRef&&row.candidateGrantSha256===window.candidateGrantSha256&&row.candidateExpiresAt===window.candidateExpiresAt,'The account grant changed. Review the staged plan again.',409);
 requireThat(now<row.expiresAt,'The staged plan expired. Review and approve it again.',409);
 requireThat(row.ownerRef===digest(p.ownerSubject)&&row.permissionRevision===p.permissionRevision&&row.installationId===p.installationId,'Review the staged plan again.',409);
 requireThat(row.answersDigest===stagingAnswersDigest(prepared.a)&&row.approvals===JSON.stringify(prepared.approvals)&&row.capCents===prepared.capCents,'Review the staged plan again.',409);
 requireThat(verifyStagingAuthorization(stagingAuthFields(row),row.stagingAuthorizationRef,row.stagingAuthorizationSignature),'The staged authorization is invalid.',409);
 const job=JSON.parse(row.job);
 requireResponder(p,job);
 requireThat(job.command==='install'&&job.runId===row.reservedRunId&&job.campaignId===c.id&&job.revision===c.revision&&job.visitScope===row.visitScope&&job.planDigest===row.planDigest&&planDigest(job)===row.planDigest,'Review the staged plan again.',409);
 requireThat(stagingAnswersDigest(job.answers)===row.answersDigest,'Review the staged plan again.',409);
 const initial=Object.fromEntries(stages.map(s=>[s,'waiting']));
 db.transaction(()=>{
  db.prepare("INSERT INTO ats_run(id,campaign,revision,status,job,stages,bindings,kit,updated) VALUES(?,?,?,'Building',?,?,?,?,?)").run(row.reservedRunId,c.id,c.revision,row.job,JSON.stringify(initial),JSON.stringify(job.bindings||{}),'[]',now);
  db.prepare("UPDATE ats_campaign SET revision=?,status='Building',runId=?,updated=? WHERE id=?").run(c.revision,row.reservedRunId,now,c.id);
  const changed=db.prepare("UPDATE ats_stage SET state='consumed',consumedAt=?,consumedRun=? WHERE campaign=? AND revision=? AND state='staged'").run(now,row.reservedRunId,c.id,c.revision);
  requireThat(Number(changed.changes)===1,'Review the staged plan again.',409);
 }).immediate();
 return {campaignId:c.id,runId:row.reservedRunId};
}
export function submit(db:DB,c:Campaign,p:Profile,b:Body){
 c=campaign(db,p,c.id);
 const r=linked(db,c,c.runId);
 if(r && r.revision===b.revision && c.status!=='Draft'){
  requireThat(jobAuthorized(p,c,r) && JSON.parse(r.job).command==='install','Reopen the current campaign.',409);
  return {runId:r.id};
 }
 requireThat(c.revision===b.revision&&c.status==='Draft'&&!locked(db,c.id),'Reopen the current draft.',409);
 if(!responderBinding(p))requireNativeResponder(p);
 const prepared=prepareSubmission(db,c,p,b);
 const stage=db.prepare("SELECT * FROM ats_stage WHERE campaign=? AND revision=? AND state='staged' ORDER BY createdAt DESC LIMIT 1").get(c.id,c.revision) as any;
 if(stage)return consumeStagingSubmission(db,c,p,prepared,stage,Date.now());
 return enqueue(db,{...c,answers:JSON.stringify(prepared.a)},p,{approvals:prepared.approvals,capCents:prepared.capCents});
}
// A prepared activation may already have opened the workflow while live is null.
// Only the current approved run and its exact, scoped prepare receipt can supply a hold.
function preparedPause(db:DB,c:Campaign,r:Run):Run|undefined{
 const job=JSON.parse(r.job);
 if(!['install','resume'].includes(job.command))return;
 const event=(name:string)=>db.prepare('SELECT data FROM ats_events WHERE runId=? AND eventId=?')
  .get(r.id,gateKey(r,name)) as {data:string}|undefined;
 const ready=event(job.command==='install'?'deployment-prepare':'deployment-resume-ready');
 if(!ready)return;
 const gate=JSON.parse(ready.data);
 if(gate.campaignId!==c.id||gate.locationId!==c.location||gate.revision!==job.revision||gate.enrollmentOpen!==false)return;
 const saved=JSON.parse(r.bindings),snapshot=job.command==='install'&&event('pause-target');
 // Keep transfer and adoption metadata from the server-owned run, never from a snapshot.
 const target=job.command==='resume'?job.bindings:snapshot?{...saved,...JSON.parse(snapshot.data)}:saved;
 try{
  if(bindingDigest(target)!==gate.bindingDigest)return;
  verifyResponderBindings(job,target);
  requireOwnedResources(db,c,target);
 }catch(error){
  if(error instanceof Issue)return;
  throw error;
 }
 return {...r,bindings:JSON.stringify(target)};
}
// Every bot this campaign may have switched on and no later Pause read back off, with the revision it was built for.
function armedBots(db:DB,c:Campaign):Map<string,number>{
 const on=new Map<string,number>(),off=new Set<string>();
 const events=db.prepare(`SELECT eventId,data FROM ats_events WHERE runId=? AND (eventId='bots-off'
   OR eventId LIKE 'gate:%:deployment-prepare' OR eventId LIKE 'gate:%:deployment-resume-ready'
   OR eventId LIKE 'snapshot:%:pause-target')`);
 for(const r of db.prepare('SELECT * FROM ats_run WHERE campaign=? ORDER BY revision DESC').all(c.id) as Run[]){
  const job=JSON.parse(r.job),rows=events.all(r.id) as {eventId:string;data:string}[];
  const found=(end:string)=>rows.filter(e=>e.eventId.endsWith(end)).map(e=>JSON.parse(e.data));
  for(const e of rows)if(e.eventId==='bots-off')for(const id of JSON.parse(e.data))off.add(id);
  let ids:unknown[]=[];
  if(job.command==='install'&&found(':deployment-prepare').length)
   ids=[...found(':pause-target').map(t=>t.agentId),JSON.parse(r.bindings).agentId];
  else if(job.command==='resume'&&found(':deployment-resume-ready').length)ids=[job.bindings.agentId];
  for(const id of ids)if(typeof id==='string'&&id&&!off.has(id)&&!on.has(id))on.set(id,job.revision);
 }
 return on;
}
// The newest run that may have switched HighLevel on and was not read back stopped since. After Edit or a
// failed update no current or live run names it, or the current one still carries the old bot.
function armedRun(db:DB,c:Campaign):Run|undefined{
 const bots=armedBots(db,c);
 let held=false;
 for(const r of db.prepare('SELECT * FROM ats_run WHERE campaign=? ORDER BY revision DESC').all(c.id) as Run[]){
  held||=['Paused','Archived'].includes(r.status);
  const prepared=preparedPause(db,c,r);
  if(!prepared)continue;
  // A bot counts until it is read off. An external responder has none, so a later hold covers it.
  const agent=JSON.parse(prepared.bindings).agentId;
  if(agent?bots.has(agent):!held)return prepared;
 }
}
// A stop may move to a refreshed permission grant; nothing else about the saved approval may differ.
function regranted(p:Profile,c:Campaign,r:Run):Run{
 const job=JSON.parse(r.job);
 if(jobAuthorized(p,c,r)||!jobAuthorized({...p,permissionRevision:job.permissionRevision},c,r))return r;
 job.permissionRevision=p.permissionRevision;job.planDigest=planDigest(job);
 return {...r,job:JSON.stringify(job)};
}
// Whether any step behind this run moved to another grant. Only a Pause does, and later jobs copy it.
function movedGrant(db:DB,r:Run|undefined):boolean{
 while(r){
  const job=JSON.parse(r.job),prior:Run|undefined=run(db,job.sourceRunId??null);
  if(prior&&JSON.parse(prior.job).permissionRevision!==job.permissionRevision)return true;
  r=prior;
 }
 return false;
}

export function command(db:DB,p:Profile,b:Body){
 if(b.command!=='pause')return act(db,p,b);
 // One transaction: a crash leaves nothing changed, or stopped with its notice. Queuing the
 // HighLevel pause is a savepoint inside it, so a failure there never undoes the stop.
 return db.transaction(()=>{
  try{return db.transaction(()=>act(db,p,b))();}
  catch(error){
   // SQLite ends the whole transaction on some errors; nothing can be written safely then.
   if(!db.inTransaction||p.enabled!==true)throw error;
   const c=campaign(db,p,String(b.campaignId)),r=c.runId?run(db,c.runId):undefined;
   const installing=c.status==='Building'&&r&&['install','resume'].includes(JSON.parse(r.job).command);
   // Nothing serves, installs, keeps a contact or is held by an outside installer: keep the refusal.
   if(!(c.live||installing||contactsHeld(db,c.id)||locked(db,c.id)))throw error;
   stopRun(db,c,r,'HighLevel was not asked to pause.'+(error instanceof Issue?' '+error.message:''));
   if(stopNote(db,c.id)==='bot_unknown')setStopNote(db,c.id,noteRun(db,c,r),'not_told');
   return {campaignId:c.id};
  }
 })();
}
function act(db:DB,p:Profile,b:Body){
 requireThat(typeof b.command==='string','Choose an action.');
 const cmd=b.command;
 if(cmd==='new')return {campaignId:create(db,p).id};
 const c=campaign(db,p,String(b.campaignId)),r=linked(db,c,c.runId);
 requireThat((cmd==='pause'||c.revision===b.revision)&&!locked(db,c.id),'This campaign is busy or has changed.',409);
 if(cmd==='duplicate'){
  const a=JSON.parse(c.answers);
  for(const v of variants)delete a["art"+v];
  delete a.path;delete a.assetId;delete a.assetUrl;
  a.offer=(a.offer||'Campaign')+' copy';
  return {campaignId:create(db,p,a).id};
 }
 if(cmd==='pause'&&r&&c.status==='Building'){
  if(JSON.parse(r.job).command==='pause')return {campaignId:c.id,runId:r.id};
  const serving=linked(db,c,c.live);
  // A revoked worker must not reopen intake on automatic retry. Keep the
  // old lease's timeout so no replacement can overlap an in-flight write.
  stopRun(db,c,r,'New entries are paused. Ask your assistant to reconcile work already in progress.');
  const found=serving&&serving.id!==r.id?serving:armedRun(db,c);
  const source=found&&regranted(p,c,found);
  if(source && jobAuthorized(p,c,source)){
   // Pause the actual native service too. The location queue waits for
   // the revoked writer to leave its previous mutation window.
   return enqueue(db,{...c,revision:c.revision+1},p,b,'pause',source);
  }
 }else if(cmd==='retry'){
  requireThat(r && ['Needs attention','Built'].includes(c.status) && r.untilMs<Date.now(),'There is no stopped build to resume.',409);
  requireThat(jobAuthorized(p,c,r),'Review and approve the current account again.',409);
  const orig=JSON.parse(r.job);
  if(orig.command==='install'&&orig.adoptionOnly&&orig.expires<=Date.now()){
   // Reopen review only. A fresh, explicit owner acceptance must precede retry.
   requireResponder(p,orig);
   requireThat(!r.fence&&c.status==='Needs attention'&&r.status===c.status&&!c.live,'Finish the previous installation first.',409);
   const reopened=db.prepare("UPDATE ats_transfer SET state='reconcile' WHERE id=? AND campaign=? AND revision=? AND digest=? AND state='closed' AND json_extract(receipt,'$.canceled') IS NULL")
      .run(orig.adoptionId,c.id,c.revision,orig.planDigest);
   requireThat(reopened.changes===1,'Review the installation with your assistant.',409);
   db.prepare("UPDATE ats_run SET issue=? WHERE id=?").run('Ask for a fresh review of the returned installation.',r.id);
   return {campaignId:c.id};
  }
  requireThat(!ownerPaused(db,r),'This work was paused. Reconcile the existing installation before editing.',409);
  if(orig.command==='install'||orig.command==='resume')requireResponder(p,orig);
  requireThat(orig.expires>Date.now()||orig.command!=='install','Review and approve your campaign again.',409);
  db.prepare("UPDATE ats_run SET status='Building',fence=NULL,issue=NULL,dirty=1,updated=? WHERE id=?").run(Date.now(),r.id);
  db.prepare("UPDATE ats_campaign SET status='Building' WHERE id=?").run(c.id);
 }else if(cmd==='edit'){
  requireThat(!['Building','Archived','Draft'].includes(c.status)&&(!r||r.untilMs<Date.now()),'Finish the current work before editing.',409);
  db.prepare("UPDATE ats_campaign SET status='Draft',revision=revision+1,step=0,runId=NULL,updated=? WHERE id=?").run(Date.now(),c.id);
 }else{
  const allowed:Record<string,string[]>={pause:['Published','Verified','Needs attention','Draft','Built'],archive:['Paused','Published','Verified','Draft','Needs attention'],restore:['Archived'],resume:['Paused'],rollback:['Paused']};
  // A bot that was never read off keeps Pause open on a Paused or Archived campaign too.
  const armed=cmd==='pause'&&!c.live?armedRun(db,c):undefined;
  requireThat(Object.hasOwn(allowed,cmd)&&(allowed[cmd].includes(c.status)||(!!armed&&['Paused','Archived'].includes(c.status))),
   'Choose an action available for this campaign.',409);
  requireThat(!r||r.untilMs<Date.now(),'Wait for the previous installer to stop.'+(cmd==='pause'?' Press Pause again in two minutes.':''),409);
  // With nothing live, a stopped install or Edit leaves the armed identities only in the prepare receipt.
  let source=linked(db,c,c.live)||armed||r;
  if(cmd==='rollback')source=db.prepare("SELECT * FROM ats_run WHERE campaign=? AND status='Verified' AND revision<? AND json_extract(job,'$.command')='install' ORDER BY revision DESC LIMIT 1").get(c.id,r?JSON.parse(r.job).revision:c.revision) as Run|undefined;
  if(!source && ['archive','restore'].includes(cmd)){
    // Archive with no box job says so when a bot may still be on.
    const on=cmd==='archive'&&armedRun(db,c);
    if(on)stopReplies(db,c,on.id);
    db.prepare("UPDATE ats_campaign SET revision=revision+1,status=?,updated=? WHERE id=?").run(cmd==='archive'?'Archived':'Draft',Date.now(),c.id);
    return {campaignId:c.id};
  }
  requireThat(source,'No saved installation is available for this action.',409);
  // Never use a canceled install's partial bindings as the fallback after its lease expires.
  const sourceJob=JSON.parse(source.job);
  const pendingAdoption=c.status==='Needs attention'&&!c.live&&sourceJob.command==='install'&&sourceJob.adoptionOnly;
  if((cmd==='pause'||cmd==='archive')&&(pendingAdoption||ownerPaused(db,source))){
   const prepared=cmd==='pause'&&preparedPause(db,c,source);
   requireThat(prepared,'Reconcile the interrupted installation before changing this campaign.',409);
   source=prepared;
  }
  // A refreshed grant must not leave the bot on: Pause queues the switch-off on the first press.
  if(cmd==='pause')source=regranted(p,c,source);
  // It may stop under that grant, never start again: only Edit and a new approval do that.
  requireThat(jobAuthorized(p,c,source)&&!(cmd==='resume'&&movedGrant(db,source)),'This installation needs a fresh account review.',409);
  // Restore and rollback start from a confirmed pause, so only a click that stops something leaves a notice.
  if(cmd==='pause'||(['archive','restore','rollback'].includes(cmd)&&c.live))stopReplies(db,c,c.live||source.id);
  return enqueue(db,{...c,revision:c.revision+1},p,b,cmd,source);
 }
 return {campaignId:c.id};
}
export function lease(db:DB,p:Profile,b:Body={}){
 // Only the authenticated writer claim advertises a renderer. Check compatibility
 // before FIFO selection so an older writer leaves newer approvals untouched.
 const v2=Object.hasOwn(b,'namePolicyVersion')&&b.namePolicyVersion==='2';
 requireThat(!Object.hasOwn(b,'namePolicyVersion')||v2,'Update your installer.',409);
 const now=Date.now();
 const selected=responderBinding(p);
 const r=db.prepare(`SELECT r.* FROM ats_run r JOIN ats_campaign c ON c.runId=r.id AND c.id=r.campaign AND c.revision=r.revision AND c.status='Building'
 WHERE c.company=? AND c.workspace=? AND c.location=? AND r.status='Building' AND r.untilMs<? AND (?=0 OR json_extract(r.job,'$.command') IN ('pause','archive','restore','rollback'))
 AND (json_type(r.job,'$.answers.namePolicyVersion') IS NULL OR
   (json_type(r.job,'$.answers.namePolicyVersion')='text' AND json_extract(r.job,'$.answers.namePolicyVersion')='2'
    AND (?=1 OR json_extract(r.job,'$.command') IN ('pause','archive','restore'))))
 AND (json_extract(r.job,'$.command') NOT IN ('install','resume') OR
  (?=1 AND json_type(r.job,'$.conversationResponder') IS NULL) OR
  (json_extract(r.job,'$.conversationResponder')=? AND json_extract(r.job,'$.responderDigest')=?))
 AND NOT EXISTS (SELECT 1 FROM ats_run busy JOIN ats_campaign other ON other.id=busy.campaign
   WHERE other.location=c.location AND busy.untilMs>=?)
 AND NOT EXISTS (SELECT 1 FROM ats_transfer t WHERE t.campaign=c.id AND t.state IN ('open','reconcile','reviewed'))
 ORDER BY r.updated LIMIT 1`).get(p.companyId,p.workspaceId,p.locationId,now,process.env.AD_TO_TEXT_STOP_BUILDS==='1'?1:0,v2?1:0,permitsNativeResponder(p)?1:0,selected?.conversationResponder??null,selected?.responderDigest??null,now) as Run|undefined;
 if(!r)return {job:null};
 const job=JSON.parse(r.job);
 const c=campaign(db,p,r.campaign);
 try{
  requireThat(jobAuthorized(p,c,r)&&(job.command!=='install'||job.expires>now),'Review this plan again before it goes live.',409);
  if(job.command==='install'||job.command==='resume')requireResponder(p,job);
  if(job.command==='install'&&job.adoptionOnly){
   job.bindings=JSON.parse(r.bindings);
   requireThat(job.bindings.imported&&job.bindings.transferId===job.adoptionId&&
    db.prepare("SELECT 1 FROM ats_transfer WHERE id=? AND campaign=? AND revision=? AND digest=? AND state='closed'")
     .get(job.adoptionId,c.id,c.revision,job.planDigest),'This handoff needs review.',409);
  }
  requireOwnedResources(db,c,job.bindings);
 }catch(error){
  if(!(error instanceof Issue))throw error;
  // Quarantine only this run. An invalid first job cannot starve the queue.
  db.prepare("UPDATE ats_run SET status='Needs attention',dirty=1,fence=NULL,untilMs=0,issue=? WHERE id=?").run(error.message,r.id);
  db.prepare("UPDATE ats_campaign SET status='Needs attention' WHERE id=?").run(r.campaign);
  return {job:null};
 }
 const fence=uid();
 db.prepare('UPDATE ats_run SET fence=?,untilMs=?,updated=? WHERE id=?').run(fence,now+120000,now,r.id);
 const asset=job.command==='install' && !job.adoptionOnly && job.answers.style!=='custom' && job.answers.assetId && db.prepare("SELECT a.data FROM ats_asset a JOIN ats_asset_purpose m ON a.id=m.asset WHERE a.id=? AND a.campaign=? AND m.purpose='photo'").get(job.answers.assetId,r.campaign) as {data:Buffer}|undefined;
 return {job:{...job,asset:asset?asset.data.toString('base64'):undefined},fence};
}
export function progress(db:DB,p:Profile,b:Body){
 const r=run(db,String(b.runId)),now=Date.now();
 requireThat(r,'Build unavailable.',404);
 const c=campaign(db,p,r.campaign);
 requireThat(c.runId===r.id && c.status==='Building' && c.revision===r.revision && !locked(db,c.id) && jobAuthorized(p,c,r) && r.fence && b.fence===r.fence&&r.untilMs>now&&r.status==='Building','This work session has expired.',409);
 requireThat(typeof b.eventId==='string'&&/^[a-zA-Z0-9_-]{1,127}$/.test(b.eventId),'Missing event.');
 // Worker event IDs cannot collide with activation, cancellation or review receipts.
 const eventId='progress:'+b.eventId;
 const serialized=JSON.stringify(b);
 const prior=db.prepare('SELECT data FROM ats_events WHERE runId=? AND eventId=?').get(r.id,eventId) as {data:string}|undefined;
 if(prior){
  requireThat(prior.data===serialized,'Progress event changed.',409);
  return {ok:true};
 }
 const job=JSON.parse(r.job),parts=JSON.parse(r.stages);
 if((job.command==='install'||job.command==='resume') && !(b.final==='Needs attention'&&b.bindings===undefined&&b.kit===undefined))requireResponder(p,job);

 if(job.command==='install'&&!(job.expires>now)){
  requireThat(b.final==='Needs attention'&&b.bindings===undefined&&b.kit===undefined,'This approval expired.',409);
 }
 if(b.stage!==undefined){
   requireThat(typeof b.stage==='string'&&stages.includes(b.stage)&&typeof b.state==='string'&&['waiting','running','blocked','review','done'].includes(b.state),'Invalid stage.');
   if(parts[b.stage]!=='done')parts[b.stage]=b.state;
 }
 let status='Building';
 if(b.final!==undefined){
  requireThat(typeof b.final==='string','Invalid status.');
  status=b.final;
  requireThat(['Needs attention','Built','Published','Paused','Archived'].includes(status),'Unsupported status.');
  const permitted:Record<string,string[]>={install:['Built','Published'],pause:['Paused'],archive:['Archived'],restore:['Paused'],resume:['Published'],rollback:['Paused']};
  requireThat(status==='Needs attention'||permitted[job.command]?.includes(status),'Wrong action result.');
 }
 requireThat(b.bindings===undefined||(b.bindings&&typeof b.bindings==='object'&&!Array.isArray(b.bindings)),'Invalid resource update.');
 const saved=JSON.parse(r.bindings);
 const patch=(b.bindings||{}) as Body;
 for(const k of ['pageTaskId','transferId','imported','adoptionId','adoptionOnly','templateSourceRevision','rollbackHeldDigest']){
  requireThat(!Object.hasOwn(patch,k)||saved[k]===patch[k],'Protected installation binding changed.',409);
 }
 const bindings={...saved,...patch};
 if(b.bindings!==undefined){
  requireWorkflowDriver(bindings);
  requireTemplateBinding(job,bindings,status==='Published'||status==='Built');
  verifyResponderBindings(job,bindings,false);
  requireOwnedResources(db,c,bindings);
 }
 if(job.command!=='install'){
  for(const key of ['pageContentDigest','workflowDigest','skill44Receipt','workflowApi','workflowDriver']){
   requireThat(bindings[key]===saved[key],'The approved workflow changed.',409);
  }
 }
 if(job.command!=='install'||job.adoptionOnly){
  for(const key of ['funnelId','funnelFolderId','mediaFolderId','workflowFolderId','pageId','stepId','agentId','workflowId','url','fragment']){
   requireThat(bindings[key]===saved[key],'The reviewed installation changed.',409);
  }
 }
 if(saved.pageTaskId)requireThat(['pageId','funnelId','stepId','pageContentDigest'].every(k=>bindings[k]===saved[k]),
   'Reconcile the existing page task before changing its page.',409);
 if(status==='Paused'||status==='Archived'){
  const action=job.command==='archive'||job.command==='restore'?'deployment-'+job.command:'deployment-hold';
  requireThat(!c.live && bindings.published===false &&
    db.prepare('SELECT 1 FROM ats_events WHERE runId=? AND eventId=?').get(r.id,gateKey(r,action)),
    'Campaign hold is incomplete.',409);
 }
 if(job.command==='rollback'&&status==='Paused'){
  requireThat(!c.live&&bindings.published===false&&['funnelId','pageId','stepId',...(external(job.conversationResponder)?['conversationResponder','responderDigest']:['agentId']),'workflowId','url','pageContentDigest','workflowDigest'].every(k=>bindings[k]&&bindings[k]===job.bindings[k]),'The restored revision needs an independent review.',409);
  db.prepare('UPDATE ats_campaign SET answers=? WHERE id=?').run(JSON.stringify(job.answers),c.id);
 }
 if(status==='Published'){
  requireRoute(db,p,job);
  requireManagedApproval(db,p,r,job);
  const opened=db.prepare('SELECT data FROM ats_events WHERE runId=? AND eventId=?').get(r.id,gateKey(r,'deployment-open')) as {data:string}|undefined;
  requireThat(!c.live && opened && JSON.parse(opened.data).bindingDigest===bindingDigest(bindings),
    'Enrollment is closed or resources changed.',409);
  verifyResponderBindings(job,bindings);
  requireThat(job.approvals.publish && bindings.published===true&&['workflowId','funnelId','funnelFolderId','pageId','stepId','url'].every(k=>bindings[k]),'Missing saved resources.');
  requireThat(safeHttps(bindings.url)&&bindings.url==='https://'+p.domain+job.answers.path,'Page address mismatch.');
  db.prepare('UPDATE ats_campaign SET live=? WHERE id=?').run(r.id,c.id);
  // A new approved publish turns HighLevel on again; an earlier stop's notice no longer describes it.
  setStopNote(db,c.id,r.id);
  automationChecked(db,r.id);
 }
 // Only a stopping run's own read-back changes the notice. A report without the code changes nothing.
 if(b.pauseState!==undefined&&!['install','resume'].includes(job.command)){
  const state=typeof b.pauseState==='string'?b.pauseState:'';
  setStopNote(db,c.id,r.id,CONFIRMED_OFF.includes(state)?undefined:Object.hasOwn(HELD,state)&&!['hand_unpublished','bots_on'].includes(state)?state:'bot_unknown');
 }
 if(job.command==='pause'&&b.final!==undefined){
  const state=typeof b.pauseState==='string'?b.pauseState:'';
  const claimsOff=status==='Paused'||[...CONFIRMED_OFF,'bot_off_published','bot_off_page_up'].includes(state);
  const asked:string[]=job.bots??[];
  // A box that sends no list switched off only the bot in its bindings.
  const read:unknown[]=Array.isArray(b.botsOff)?b.botsOff:claimsOff?[job.bindings.agentId]:[];
  db.prepare("INSERT OR REPLACE INTO ats_events VALUES(?,'bots-off',?,?)")
   .run(r.id,JSON.stringify(asked.filter(id=>read.includes(id))),now);
  const on=asked.filter(id=>!read.includes(id));
  // One bot reported not stopped already has its own sentence.
  if(on.length&&(claimsOff||(!!state&&asked.length>1))){
   const bots=armedBots(db,c);
   setStopNote(db,c.id,r.id,'bots_on',on.map(id=>bots.get(id)??0).sort((x,y)=>x-y)
    .map(revision=>revision?'the assistant built for Revision '+revision:'an assistant built earlier').join(', '));
  }
 }
 requireThat(b.kit===undefined||(Array.isArray(b.kit)&&job.command==='install'&&!job.adoptionOnly),'Invalid creative update.');
 const kit=b.kit||JSON.parse(r.kit);
 db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(r.id,eventId,serialized,now);
 const why=typeof b.reason==='string'&&Object.hasOwn(STOP_SENTENCES,b.reason)?STOP_SENTENCES[b.reason]:undefined;
 // shortcut: a worker that sends no reason still gets the no-pictures text for operator-approved pictures; drop once every worker sends codes.
 const issue=status==='Built'?'Installation saved as a draft. Retry after publication is enabled or edit to approve a new plan.':status==='Needs attention'&&why?why:status==='Needs attention'&&b.reason===undefined&&b.stage==='creative'&&!job.capCents&&!job.approvals.suppliedArt?'The picture step stopped because this campaign has no pictures of your own. Press Edit campaign, add four under Use your own ad images (two tall 1080 × 1920, two square 1080 × 1080), then press Build & Publish. Your saved work is safe, and you will need to approve again.':status==='Needs attention'?'The '+(stages.includes(String(b.stage))?String(b.stage):'campaign')+' step stopped. Your saved work is safe. Ask your assistant to review it. Resume after the issue is fixed.':null;
 db.prepare('UPDATE ats_run SET status=?,stages=?,kit=?,bindings=?,issue=?,fence=?,untilMs=?,dirty=1,updated=? WHERE id=?')
  .run(status,JSON.stringify(parts),JSON.stringify(kit),JSON.stringify(bindings),issue,b.final?null:r.fence,b.final?0:now+120000,now,r.id);
 db.prepare('UPDATE ats_campaign SET status=?,updated=? WHERE id=?').run(status,now,c.id);
 return {ok:true};
}
export function certify(db:DB,p:Profile,b:Body){
 const r=run(db,String(b.runId));
 requireThat(r && r.status==='Published','Publication pending.',409);
 const c=campaign(db,p,r.campaign),kit=JSON.parse(r.kit),job=JSON.parse(r.job);
 requireThat(jobAuthorized(p,c,r)&&c.revision===r.revision&&c.status==='Published'&&c.live===r.id&&c.runId===r.id&&b.planDigest===job.planDigest&&b.firstReplies===1&&typeof b.score==='number'&&b.score>=8.5&&b.score<=10,'More review is needed.');
 requireResponder(p,job);
 const refs=b.evidence as Record<string,string>;
 requireThat(refs && ['folder','page','workflow',external(job.conversationResponder)?'responderBinding':'nativeTranslation','firstTurn','secondTurn','device','goal','isolation','recovery','reviewer'].every(k=>typeof refs[k]==='string'&&refs[k].trim()),'Missing evidence.');
 requireThat(!locked(db,c.id),'Finish your transfer first.',409);
 const hasCopy=(k:Record<string,unknown>)=>typeof k.headline==='string'&&typeof k.body==='string'&&k.headline.trim().length>0&&k.body.trim().length>0;
 requireThat(kit.length===4 && ['A','B','C','D'].every((v,i)=>kit.some((k:Record<string,string|number>)=>k.variant===v&&k.width===1080&&k.height===(i<2?1920:1080)&&hasCopy(k)&&safeHttps(String(k.imageUrl))&&safeHttps(String(k.url))&&new URL(String(k.url)).searchParams.get('creative')===v&&new URL(String(k.url)).origin==='https://'+p.domain&&new URL(String(k.url)).searchParams.getAll('creative').length===1&&new URL(String(k.url)).searchParams.getAll('revision').length===1&&new URL(String(k.url)).pathname===job.answers.path&&new URL(String(k.url)).searchParams.get('revision')===String(job.revision))),'Finish your four ads first.');
 requireThat(new Set(kit.map((k:{imageUrl:string})=>k.imageUrl)).size===4,'Four distinct images are needed.');
 const certification='certified:'+(JSON.parse(r.bindings).transferId||'original');
 db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(r.id,certification,JSON.stringify(b),Date.now());
 db.prepare("UPDATE ats_run SET status='Verified',stages=?,dirty=1 WHERE id=?").run(JSON.stringify(Object.fromEntries(stages.map(k=>[k,'done']))),r.id);
 db.prepare("UPDATE ats_campaign SET status='Verified' WHERE id=?").run(c.id);
 return {ok:true};
}