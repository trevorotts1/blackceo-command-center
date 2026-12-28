/** One authenticated EVENT service. No browser action, text sender or native bot fallback. */
import {type DB, type Profile, type Run, requireThat, digest, uid, campaign, run} from './store';
import {requireResponder,verifyResponderBindings} from './responder-binding';
import {scope} from './service-auth';
import {requireRoute} from './receiver';
import {bindingDigest,gateKey,jobAuthorized,locked} from './jobs';

type Data=Record<string,unknown>;
export const HANDOFF_REQUEST='ats.responder-handoff-request.v1';
const denied='This conversation is unavailable for handoff.';
const fields=['claimId','conversationResponder','locationId','campaignId','revision','contactId',
 'conversationId','messageId','receivingNumber','phone','messageBody'] as const;
const E164=/^\+[1-9]\d{7,14}$/;
function checked(p:Profile,b:Data){
 const release=process.env.AD_TO_TEXT_RELEASE;
 requireThat(release && Object.hasOwn(p,'conversationResponder') && p.conversationResponder==='openclaw' &&
  b.conversationResponder===p.conversationResponder && b.locationId===p.locationId &&
  fields.every(k=>Object.hasOwn(b,k)) && Number.isSafeInteger(b.revision) && Number(b.revision)>0 &&
  [b.claimId,b.locationId,b.campaignId,b.contactId,b.conversationId,b.messageId,p.installationId,p.tenantId]
    .every(v=>typeof v==='string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(v)) &&
  typeof b.receivingNumber==='string' && E164.test(b.receivingNumber) && p.lines.includes(b.receivingNumber) &&
  typeof b.phone==='string' && E164.test(b.phone) && b.phone!==b.receivingNumber &&
  typeof b.messageBody==='string' && !!b.messageBody.trim() && b.messageBody.length<16000 && !b.messageBody.includes('\0') &&
  (!p.pilotOnly||p.pilotContactIds?.includes(String(b.contactId))),denied,403);
 // The route has already verified the signed release, exact profile and EVENT scope.
 return {...scope(p),releaseDigest:digest(release),...Object.fromEntries(fields.map(k=>[k,b[k]]))};
}

function active(db:DB,p:Profile,r:Run,b:Data){
 const c=campaign(db,p,r.campaign),job=JSON.parse(r.job);
 requireThat(c.live===r.id && c.id===b.campaignId && ['Published','Verified'].includes(r.status) &&
  jobAuthorized(p,c,r) && job.revision===b.revision && job.number===b.receivingNumber && !locked(db,c.id),denied,409);
 requireResponder(p,job);
 verifyResponderBindings(job,JSON.parse(r.bindings));
 const gate=db.prepare('SELECT data FROM ats_events WHERE runId=? AND eventId=?')
  .get(r.id,gateKey(r,'deployment-open')) as {data:string}|undefined;
 const proof=gate && JSON.parse(gate.data);
 requireThat(proof?.enrollmentOpen===true && proof.bindingDigest===bindingDigest(JSON.parse(r.bindings)),denied,409);
 requireRoute(db,p,job);
}

function subject(p:Profile,contact:unknown){
 return digest(JSON.stringify([p.installationId,p.locationId,contact]));
}

// A confirmed paid outcome stops new automated selling for that campaign and
// contact until the payment is fully refunded. Keep the conversation rows so a
// full refund can reverse the hold without losing the approved thread.
export function sellingStopped(db:DB,location:string,contact:string,campaign:string,pilot:boolean){
 // Match reporting's latest version per object, never count a redelivery as a second refund.
 return !!db.prepare(`WITH history AS (
  SELECT *,ROW_NUMBER() OVER (PARTITION BY provider,objectType,objectId
    ORDER BY atMs DESC,eventVersion DESC,event DESC) AS latest
  FROM ats_outcome WHERE location=? AND contact=? AND campaign=? AND pilot=? AND kind IN ('paid','refunded')
 ) SELECT 1 FROM history p WHERE p.latest=1 AND p.kind='paid'
  AND p.amount>COALESCE((SELECT SUM(r.amount) FROM history r WHERE r.latest=1 AND r.kind='refunded'
    AND r.provider=p.provider AND r.relatedObjectId=p.objectId AND r.currency=p.currency AND r.thread=p.thread),0)
  LIMIT 1`).get(location,contact,campaign,pilot?1:0);
}

// A refund may admit a new inbound. It cannot revive an outstanding pre-payment reply.
export function withdrawPaidClaims(db:DB,p:Profile,contact:string,campaignId:string){
 db.prepare(`DELETE FROM ats_responder_claim WHERE subject=? AND runId IN
  (SELECT id FROM ats_run WHERE campaign=? AND json_extract(job,'$.pilotOnly')=?)`)
  .run(subject(p,contact),campaignId,p.pilotOnly?1:0);
}

// Pin the thread only after a registered, approved acquisition, and make
// continuation possible only after the authenticated consumer redeemed it.
function threadBinding(p:Profile,r:Run,event:Data){
 return digest(JSON.stringify([scope(p),process.env.AD_TO_TEXT_RELEASE,r.id,r.revision,r.campaign,
    gateKey(r,'deployment-open'),event.contactId,event.conversationId,event.from,event.to,p.pilotOnly]));
}
export function sameOperator(p:Profile,event:Data){
 return (event.owner==='none' && event.activeAgentId==null) ||
   (event.owner==='openclaw' && Object.hasOwn(p,'openclawAgentId') && typeof p.openclawAgentId==='string' &&
    /^[a-zA-Z0-9_.:-]{1,256}$/.test(p.openclawAgentId) && event.activeAgentId===p.openclawAgentId);
}
const acceptedThread=`SELECT 1 FROM ats_responder_thread t
  JOIN ats_owner o ON o.location=? AND o.contact=? AND o.thread=? AND o.campaign=? AND o.owner='openclaw_inbound'
  JOIN ats_message m ON m.location=o.location AND m.contact=o.contact AND m.thread=o.thread
    AND m.campaign=o.campaign AND m.revision=? AND m.provider='ghl' AND m.pilot=? AND m.atMs=o.acquired
    AND m.decision='handoff' AND m.attribution='registered' AND m.code IS NOT NULL
  WHERE t.subject=? AND t.accepted IS NOT NULL AND t.lastAt BETWEEN o.acquired AND ? AND o.acquired>=?`;
export function continuedThread(db:DB,p:Profile,r:Run,event:Data,at:number){
 return sameOperator(p,event) && !!db.prepare(acceptedThread+' AND t.binding=?')
  .get(p.locationId,event.contactId,event.conversationId,r.campaign,r.revision,p.pilotOnly?1:0,
    subject(p,event.contactId),at,r.updated,threadBinding(p,r,event));
}

// Check ownership before the live outcome transfers the thread and revokes the claim.
// Only an internal task is authorized here. A reply also requires the exact message binding.
export function ownsEscalation(db:DB,p:Profile,r:Run,contact:string,thread:string,at:number){
 return !!db.prepare(acceptedThread)
  .get(p.locationId,contact,thread,r.campaign,r.revision,p.pilotOnly?1:0,subject(p,contact),at,r.updated);
}

export function revokeHandoff(db:DB,p:Profile,contact:string){
 db.prepare('DELETE FROM ats_responder_thread WHERE subject=?').run(subject(p,contact));
 db.prepare('DELETE FROM ats_responder_claim WHERE subject=?').run(subject(p,contact));
}

export function reserveHandoff(db:DB,p:Profile,r:Run,event:Data,expiresMs:number,at:number,owned:boolean){
 const now=Date.now(),claimId=uid(),expiresAtUnix=Math.floor(Math.min(now+90000,expiresMs)/1000);
 requireThat(db.inTransaction && expiresAtUnix*1000>now,denied,409);
 requireThat(!sellingStopped(db,p.locationId,String(event.contactId),r.campaign,p.pilotOnly===true),'Selling is stopped for this paid contact.',409);
 // A hand-off tells the outside responder the receiving number was verified; a texting-app text names none.
 requireThat(!event.appText,'A text through the texting app is not handed to an outside responder.',409);
 const data={claimId,conversationResponder:'openclaw',locationId:p.locationId,campaignId:r.campaign,
  revision:event.revision,contactId:event.contactId,conversationId:event.conversationId,messageId:event.messageId,
  receivingNumber:event.to,phone:event.from,messageBody:event.body};
 const bound=checked(p,data);
 active(db,p,r,data);
 const ref=subject(p,event.contactId),binding=threadBinding(p,r,event);
 if(owned){
  requireThat(db.prepare('UPDATE ats_responder_thread SET lastAt=? WHERE subject=? AND binding=? AND accepted IS NOT NULL AND lastAt<=?')
    .run(at,ref,binding,at).changes===1,denied,409);
 }else{
  revokeHandoff(db,p,String(event.contactId));
  db.prepare('INSERT INTO ats_responder_thread(subject,binding,lastAt) VALUES(?,?,?)').run(ref,binding,at);
 }
 db.prepare('DELETE FROM ats_responder_claim WHERE expires<=?').run(Math.floor(now/1000));
 // Binding includes the complete account scope and exact original message. No raw SMS or phones stored.
 db.prepare('INSERT INTO ats_responder_claim(id,binding,subject,runId,expires) VALUES(?,?,?,?,?)')
  .run(claimId,digest(JSON.stringify(bound)),subject(p,event.contactId),r.id,expiresAtUnix);
 return {decision:'handoff',conversationResponder:'openclaw',claimId,campaignId:r.campaign,revision:event.revision,expiresAtUnix};
}

export function consumeHandoff(db:DB,p:Profile,b:Data){
 const check=b.operation==='handoff-check';
 requireThat(db.inTransaction && b.schema===HANDOFF_REQUEST && (check||b.operation==='handoff') &&
  Object.keys(b).length===fields.length+2,denied,403);
 const bound=checked(p,b),now=Date.now();
 const claim=db.prepare(`SELECT runId,expires,consumed FROM ats_responder_claim
  WHERE id=? AND binding=? AND expires>?`).get(b.claimId,digest(JSON.stringify(bound)),Math.floor(now/1000)) as
  {runId:string;expires:number;consumed:number|null}|undefined;
 requireThat(claim && (check ? claim.consumed!==null : claim.consumed===null),denied,409);
 const r=run(db,claim.runId);
 requireThat(r,denied,409);
 active(db,p,r,b);
 requireThat(!sellingStopped(db,p.locationId,String(b.contactId),r.campaign,p.pilotOnly===true),'Selling is stopped for this paid contact.',409);
 const ref=subject(p,b.contactId);
 const binding=threadBinding(p,r,{...b,from:b.phone,to:b.receivingNumber});
 const current=db.prepare(`SELECT m.decision FROM ats_owner o JOIN ats_message m ON m.location=o.location
  AND m.campaign=o.campaign AND m.contact=o.contact AND m.thread=o.thread AND m.atMs>=o.acquired
  JOIN ats_responder_thread t ON t.subject=? AND t.binding=? AND m.atMs<=t.lastAt
  WHERE o.location=? AND o.contact=? AND o.thread=? AND o.campaign=? AND o.owner='openclaw_inbound'
  AND m.message=? AND m.revision=? AND m.provider='ghl'
  AND ((m.decision='handoff' AND m.attribution='registered' AND m.code IS NOT NULL)
    OR (m.decision='follow-up' AND m.code IS NULL AND t.accepted IS NOT NULL))
  AND m.pilot=?`).get(ref,binding,p.locationId,b.contactId,b.conversationId,b.campaignId,b.messageId,b.revision,p.pilotOnly?1:0) as {decision:string}|undefined;
 requireThat(current && claim.expires*1000>Date.now(),denied,409);
 if(!check)requireThat(db.prepare('UPDATE ats_responder_claim SET consumed=? WHERE id=? AND consumed IS NULL')
  .run(now,b.claimId).changes===1,denied,409);
 const follow=current.decision==='follow-up';
 if(!check&&!follow)db.prepare('UPDATE ats_responder_thread SET accepted=? WHERE subject=? AND binding=? AND accepted IS NULL')
  .run(now,ref,binding);
 return {...bound,schema:'ats.responder-handoff.v1',decision:'handoff',authenticated:true,
  receivingLine:b.receivingNumber,expiresAtUnix:claim.expires,direction:'inbound',channel:'sms',
  activeClaim:true,permissionVerified:true,priorityCodeMatched:!follow,...(follow?{continuationVerified:true}:{}),receivingNumberVerified:true,ownershipVerified:true};
}
