import {responderMatches,external} from './responder-binding';
import {reserveHandoff,revokeHandoff,sameOperator,continuedThread,ownsEscalation,sellingStopped,withdrawPaidClaims} from './responder-handoff';
import { evaluateInbound, parseCode } from './sms.mjs';
import { heldKind } from './optout.mjs';
import {smsMessageTypeId} from './sms-trigger';
import {extractTriggerIdentity} from './workflow-runtime-output';
import { type DB, type Profile, type Run, type Campaign, campaign, digest, fixedOffsetMinutes, permitsNativeResponder, requireThat } from './store';

import {jobAuthorized,gateKey,bindingDigest,handUnpublished,automationChecked} from './jobs';

type Input = Record<string,unknown>;
export function field(v:unknown){
 requireThat(typeof v==='string' && v.length>0 && v===v.trim() && v.length<256 && !/[\x00-\x1f]/.test(v),'Missing reference.');
 return v;
}
// Match only the reviewed code-like grammar (sms.mjs candidate). A broad
// four-character-plus-hyphen match misreads ordinary replies such as
// "same-day" or "free-form" as campaign references and drops continuations.
const CODE_REFERENCE=/(?<![\p{L}\p{N}_-])[a-z0-9]{4}-(?:[a-z0-9]-[a-z0-9_-]*|[abcdu]?(?![\p{L}\p{N}_]))/giu;
export function codeReferencePrefixes(body:unknown){
 if(typeof body!=='string')return [];
 return Array.from(body.matchAll(CODE_REFERENCE),match=>match[0].slice(0,4).toUpperCase());
}
const DAY = 86_400_000;
const ATTRIBUTION_WINDOW = 30 * DAY;
const VARIANTS = ['A','B','C','D','U'] as const;
const APPOINTMENTS = ['appointment-pending','booked','rescheduled','canceled','attended','no-show'];
const HANDOFFS = ['handoff','handoff-accepted','handoff-resolved'];
const OUTCOMES = [
  'qualified','assisted',...APPOINTMENTS,'paid','refunded',...HANDOFFS,'closed','released','opted-in',
];
function providerName(value: unknown): string {
  const provider = value === undefined ? 'ghl' : field(value);
  requireThat(/^[a-z][a-z0-9_-]{0,31}$/.test(provider), 'Invalid provider.');
  return provider;
}
function providerTime(value: unknown, observed: number): number {
  requireThat(typeof value === 'number' && Number.isSafeInteger(value) &&
    value > 0 && value <= observed + 60_000, 'Missing provider evidence.');
  return value;
}
function cohort(value: unknown): number {
  requireThat(typeof value === 'boolean', 'Identify production or pilot evidence.');
  return value ? 1 : 0;
}
function active(db:DB,p:Profile,where:"c.prefix"|"json_extract(r.job,'$.visitScope')",v:string) {
 const r=db.prepare(`SELECT r.* FROM ats_campaign c JOIN ats_run r ON c.live=r.id AND r.campaign=c.id AND r.status IN ('Published','Verified')
 WHERE c.company=? AND c.location=? AND c.workspace=? AND ${where}=?`)
 .get(p.companyId,p.locationId,p.workspaceId,v) as Run|undefined;
 if(!r||!jobAuthorized(p,campaign(db,p,r.campaign),r))return;
 if(!db.prepare('SELECT 1 FROM ats_events WHERE runId=? AND eventId=?').get(r.id,gateKey(r,'deployment-open')))return;
 return r;
}
export function register(db:DB,p:Profile,b:Input){
 const now=Date.now(),scope=field(b.visitScope);
 const r=active(db,p,"json_extract(r.job,'$.visitScope')",scope);
 requireThat(r,'Unknown campaign.',404);
 const job=JSON.parse(r.job), code=parseCode(field(b.code),job.prefix);
 requireThat(code && code===b.code && b.origin==='https://'+job.answers.domain,'Invalid visit.',403);
 const key=scope+':'+Math.floor(now/60000);
 db.prepare('DELETE FROM ats_limits WHERE expires<?').run(now);
 const limit=db.prepare(`INSERT INTO ats_limits VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count`).get(key,now+120000) as {count:number};
 if(limit.count>600)return {accepted:false};
 const pilot=job.pilotOnly===true?1:0;
 const kind = b.kind === 'tap' ? 'tap' : 'view';
 requireThat(b.kind === undefined || b.kind === 'view' || b.kind === 'tap', 'Invalid traffic event.');
 const eventId = b.eventId === undefined ? kind + ':' + code : field(b.eventId);
 db.transaction(() => {
  db.prepare('INSERT OR IGNORE INTO ats_visit (campaign,revision,code,created,contact,pilot) VALUES(?,?,?,?,NULL,?)')
    .run(r.campaign,job.revision,code,now,pilot);
  db.prepare(`INSERT INTO ats_traffic (campaign,revision,code,kind,observed,pilot,eventId)
    SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM ats_traffic WHERE campaign=? AND revision=? AND pilot=? AND eventId=?
    )`).run(r.campaign,job.revision,code,kind,now,pilot,eventId,r.campaign,job.revision,pilot,eventId);
 }).immediate();
 return {accepted:true};
}
// The box writer's status check: which automations are live, which it read back as published, and which as not.
export function automations(db:DB,p:Profile,b:Input){
 const live=db.prepare(`SELECT r.* FROM ats_campaign c JOIN ats_run r ON c.live=r.id AND r.campaign=c.id
  WHERE c.company=? AND c.location=? AND c.workspace=?`).all(p.companyId,p.locationId,p.workspaceId) as Run[];
 if(b.checked!==undefined){
  requireThat(Array.isArray(b.checked),'Missing reference.');
  for(const r of live)if((b.checked as unknown[]).includes(r.id))automationChecked(db,r.id);
  return {ok:true};
 }
 if(b.unpublished===undefined)return {ok:true,automations:live.map(r=>({job:JSON.parse(r.job),bindings:JSON.parse(r.bindings)}))};
 const id=field(b.unpublished),run=live.find(r=>r.id===id),now=Date.now();
 // A report for a run that is no longer live changes nothing.
 if(!run)return {ok:true,applied:false};
 db.prepare("UPDATE ats_owner SET owner='human',acquired=? WHERE campaign=? AND owner IN ('native_ghl','openclaw_inbound')").run(now,run.campaign);
 db.prepare("UPDATE ats_run SET status='Needs attention',dirty=1,updated=? WHERE id=?").run(now,run.id);
 handUnpublished(db,run.campaign,run.id);
 db.prepare("UPDATE ats_campaign SET live=NULL,status=CASE WHEN status IN ('Published','Verified') THEN 'Needs attention' ELSE status END,updated=? WHERE id=?").run(now,run.campaign);
 return {ok:true,applied:true};
}
// Shared by live, observation-only, opt-out, and historical ingestion.
// Reject before looking up a conversation or changing even a review record.
export function requirePilotContact(p:Profile,b:Input){
 if(p.pilotOnly!==true)return;
 const contact=field(b.contactId);
 requireThat(b.pilot===true&&Array.isArray(p.pilotContactIds)&&p.pilotContactIds.includes(contact),
   'This contact is outside the approved pilot.',403);
}
/** Who made the standing stop: 'customer' only for their own text; a stop with no source is a person's. */
export function stopSource(db:DB,location:string,contact:string):'customer'|'person'|undefined{
 const row=db.prepare(`SELECT s.source FROM ats_owner o LEFT JOIN ats_stop_source s USING(location,contact)
   WHERE o.location=? AND o.contact=? AND o.owner IN ('suppressed','human-suppressed')`).get(location,contact) as
   {source:string|null}|undefined;
 return row&&(row.source==='customer'?'customer':'person');
}

export function incoming(db:DB,p:Profile,b:Input,signedUntil=0) {
 requirePilotContact(p,b);
 const now=Date.now(),location=p.locationId, contact=field(b.contactId), thread=field(b.conversationId), id=field(b.messageId);
 requireThat(extractTriggerIdentity({messageId:id,conversationId:thread}).ok,'Invalid message identity.');
 const provider = providerName(b.provider);
 const historical = b.historical === true || b.recordOnly === true || b.reconciled === true;
 const at = providerTime(b.atMs ?? b.receivedAtMs, now);
 requireThat(['historical','recordOnly','reconciled','observationOnly'].every(k=>b[k]===undefined||typeof b[k]==='boolean'),
  'Invalid message scope.');
 requireThat(b.locationId===location && typeof b.body==='string' && b.body.length<16000,'Invalid message.');
 const ignore={decision:'ignore'};
 // Only when a caller supplies a HighLevel subtype: accept the two reviewed SMS
 // spellings (2 standard, 20 custom-provider) and fail closed on conflict/unknown.
 if (['messageType','messageTypeId','messageTypeString'].some(k => b[k] !== undefined) && smsMessageTypeId(b) === null) return ignore;
 // Read without the campaign's code, so "CODE stop" is not dropped above as old or pilot-tagged.
 const prefix=(db.prepare('SELECT prefix FROM ats_campaign WHERE id=? AND company=? AND location=? AND workspace=?')
  .get(String(b.campaignId),p.companyId,location,p.workspaceId) as {prefix:string}|undefined)?.prefix;
 const stopText=heldKind(String(b.body),prefix)==='stop',asksStop=stopText||b.optOut===true;
 // A stop copied while the location was a pilot still counts after the move to production.
 if(typeof b.pilot!=='boolean'||(!asksStop&&b.pilot!==(p.pilotOnly===true))||
   (!historical&&(provider!=='ghl'||(!asksStop&&at<now-120000)||at>now+5000)))return ignore;
 if(typeof b.campaignId!=='string'||!Number.isSafeInteger(b.revision))return ignore;
 const target=campaign(db,p,b.campaignId);
 // A stop needs no current approval or revision, only a line this campaign was installed on.
 const original=(asksStop
  ? db.prepare("SELECT * FROM ats_run WHERE campaign=? AND json_extract(job,'$.command')='install' AND json_extract(job,'$.number')=?")
    .get(target.id,String(b.to))
  : db.prepare('SELECT * FROM ats_run WHERE campaign=? AND revision=?').get(target.id,b.revision)) as Run|undefined;
 if(!original||(!asksStop&&!jobAuthorized(p,target,original)))return ignore;
 const plan=JSON.parse(original.job);
 if(plan.command!=='install'||b.to!==plan.number)return ignore;
 if(b.direction!=='inbound'||b.channel!=='SMS'||(!asksStop&&!p.lines.includes(String(b.to))))return ignore;
 // Signed readbacks can withdraw an outstanding claim even on a code-free follow-up.
 if(!historical && signedUntil>now && (!sameOperator(p,b)||b.replyPermitted!==true||b.suppressed||b.optOut)){
  revokeHandoff(db,p,contact);
 }
 // Persist an observed human takeover on this exact owned thread so a later
 // observed release can clear it and re-entry can follow. Never insert a new hold.
 if(!historical && b.observationOnly!==true && b.owner==='human'){
  db.prepare(`UPDATE ats_owner SET
   owner=CASE WHEN owner IN ('suppressed','human-suppressed') THEN 'human-suppressed' ELSE 'human' END,
   acquired=? WHERE location=? AND contact=? AND campaign=? AND thread=? AND acquired<=?`)
   .run(at,location,contact,target.id,thread,at);
 }
 if(asksStop||b.suppressed===true){
  if(!historical){
   // A standing stop keeps its source: the Do Not Disturb flag our own block sets arrives on the
   // customer's next text. With nothing stored, a record made only from a flag is a person's.
   const source=stopSource(db,location,contact)??(stopText?'customer':'person');
   // A new STOP must persist even before enrollment, and even when a later text was claimed first.
   // A human hold survives opt-in.
   db.prepare(`INSERT INTO ats_owner(location,contact,campaign,thread,owner,acquired)
    VALUES(?,?,?,?,'suppressed',?) ON CONFLICT(location,contact) DO UPDATE SET
    owner=CASE WHEN owner IN ('human','human-suppressed') THEN 'human-suppressed' ELSE 'suppressed' END,
    campaign=CASE WHEN owner IN ('human','human-suppressed') THEN campaign ELSE excluded.campaign END,
    thread=CASE WHEN owner IN ('human','human-suppressed') THEN thread ELSE excluded.thread END,
    acquired=MAX(ats_owner.acquired,excluded.acquired)`).run(location,contact,target.id,thread,at);
   db.prepare('INSERT OR REPLACE INTO ats_stop_source VALUES(?,?,?)').run(location,contact,source);
   revokeHandoff(db,p,contact);
  }
  return ignore;
 }
 // External callbacks are observational. Only the joined, signed inbound can
 // claim the message ID. A callback arriving first cannot starve that path.
 if(!historical && external(p.conversationResponder) && !signedUntil && external(plan.conversationResponder))return {decision:'record-only'};
 const pilot = cohort(b.pilot);
 const duplicate = db.prepare('SELECT campaign,revision,contact,thread,pilot,atMs FROM ats_message WHERE location=? AND provider=? AND message=?')
   .get(location,provider,id) as {campaign:string;revision:number;contact:string;thread:string;pilot:number;atMs:number}|undefined;
 if (duplicate) {
  requireThat(duplicate.campaign===target.id && duplicate.revision===b.revision &&
   duplicate.contact===contact && duplicate.thread===thread && duplicate.pilot===pilot && duplicate.atMs===at,
   'Conflicting message reference.',409);
  return {...ignore,accepted:false,duplicate:true};
 }
 const prior = db.prepare('SELECT * FROM ats_owner WHERE location=? AND contact=?').get(location,contact) as {owner:string;campaign:string;thread:string;acquired:number}|undefined;
 const stopped = !historical && sellingStopped(db,location,contact,target.id,pilot===1);
 const owned=!stopped && prior?.owner==='openclaw_inbound' && prior.thread===thread && prior.campaign===target.id &&
   p.conversationResponder==='openclaw' && signedUntil>now && !historical && b.observationOnly!==true &&
   b.replyPermitted===true && b.suppressed===false && b.optOut===false && original.id===target.live &&
   responderMatches(p,plan) && continuedThread(db,p,original,b,at);
 const references=codeReferencePrefixes(b.body);
 const matches=[...new Set(references)].map(prefix=>active(db,p,'c.prefix',prefix)).filter((x):x is Run=>!!x);
 const r = historical && references.length ? original : (matches.length === 1 ? matches[0] : undefined);
 const saveInbound = (run: Run, variant: string, decision: string, code: string | null, attribution: string) =>
   db.prepare(`INSERT OR IGNORE INTO ats_message
     (location,provider,message,campaign,revision,contact,thread,code,variant,decision,atMs,observedAtMs,pilot,attribution)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(location,provider,id,run.campaign,JSON.parse(run.job).revision,contact,thread,
       code,variant,decision,at,now,pilot,attribution).changes;
 if (!r) {
  const ambiguous = matches.length > 1;
  if (ambiguous) {
   const chosen = matches.find(candidate => candidate.campaign === b.campaignId);
   if (chosen && JSON.parse(chosen.job).revision===b.revision) saveInbound(chosen,'U','review',null,'none');
   return {decision:'review',reason:'ambiguous'};
  }
  // A code-free continuation is counted independently of acquisition.
  if (!references.length && prior?.thread === thread && prior.campaign===target.id && !['suppressed','human-suppressed'].includes(prior.owner)) {
   const entry = db.prepare(`SELECT revision FROM ats_message
     WHERE location=? AND campaign=? AND contact=? AND thread=? AND pilot=? AND decision IN ('claimed','handoff')
       AND atMs<=? ORDER BY atMs DESC,message DESC LIMIT 1`)
     .get(location,prior.campaign,contact,thread,pilot,at) as {revision:number}|undefined;
   if(entry?.revision===original.revision){
    if(owned && b.body.trim() && !/\bpriority\s+code\b/i.test(b.body)){
     const assessment=evaluateInbound({...b,companyId:p.companyId},plan,
       {authenticated:true,campaignActive:true,replyPermitted:true,suppressed:false,optOut:false,duplicate:false});
     if(assessment.reason==='no-campaign-reference' && saveInbound(original,'U','follow-up',null,'none')){
      return reserveHandoff(db,p,original,b,signedUntil,at,true);
     }
    }
    saveInbound(original,'U','follow-up',null,'none');
   }
  }
  return ignore;
 }
 const job=JSON.parse(r.job);
 if(b.campaignId!==r.campaign||b.observationOnly===true)return ignore;
 // Publication is the start of a new eligibility window, including resume.
 // A delayed webhook must not claim a text from the previous window.
 if(!historical&&at<r.updated)return ignore;
 if(!historical && (b.revision!==job.revision || b.campaignId!==job.campaignId))return ignore;
 requireThat(['replyPermitted','suppressed','optOut'].every(k=>typeof b[k]==='boolean'),'Missing messaging permissions.');
 const code=parseCode(b.body,job.prefix);
 const visit = code && db.prepare('SELECT created,contact FROM ats_visit WHERE campaign=? AND revision=? AND code=? AND pilot=?')
   .get(r.campaign,job.revision,code,pilot) as {created:number;contact:string|null}|undefined;
 const last=db.prepare("SELECT MAX(atMs) AS atMs FROM ats_message WHERE campaign=? AND contact=? AND decision IN ('claimed','handoff') AND pilot=?")
   .get(r.campaign,contact,pilot) as {atMs:number|null};
 // The approved deployment receipt binds the bot to this campaign. Never infer
 // the live bot identity from a generic native_ghl ownership label.
 let approvedAgent:string|undefined;
 try {
  const bindings=JSON.parse(r.bindings), opened=db.prepare('SELECT data FROM ats_events WHERE runId=? AND eventId=?').get(r.id,gateKey(r,'deployment-open')) as {data:string}|undefined;
  const proof=opened && JSON.parse(opened.data);
  if(proof?.enrollmentOpen===true && proof.bindingDigest===bindingDigest(bindings) && typeof bindings.agentId==='string') approvedAgent=bindings.agentId;
 } catch { /* Missing or inconsistent deployment proof must never allow a restart. */ }
 const native=!stopped && permitsNativeResponder(p)&&responderMatches(p,job);
 const handoff=!stopped && responderMatches(p,job) && p.conversationResponder==='openclaw' && signedUntil>now && !historical &&
   (owned||(!prior && b.owner==='none' && b.activeAgentId==null)) && !!visit && visit.created>=now-DAY && (!visit.contact||visit.contact===contact);
 const pilotRestart = native && p.pilotOnly===true && p.pilotEveryMessage===true && job.pilotOnly===true && job.pilotEveryMessage===true && job.answers.reentry==='pilot-every-message' &&
   !!prior && prior.owner==='native_ghl' && prior.campaign===r.campaign && prior.thread===thread &&
   b.owner==='native_ghl' && typeof b.activeAgentId==='string' && !!approvedAgent && b.activeAgentId===approvedAgent && at>=prior.acquired;
 const state={
   authenticated:true,campaignActive:true,replyPermitted:historical||b.replyPermitted,suppressed:b.suppressed,optOut:b.optOut,duplicate:false,
   owner:pilotRestart || (owned&&handoff) ? 'none' : prior?.owner||b.owner,
   entryAllowed:(native||handoff) && !historical && (pilotRestart || (owned&&handoff) || (!prior && b.owner==='none' && b.activeAgentId==null && (!last.atMs ||
     (job.answers.reentry==='repeat' && at-last.atMs>=DAY) || (p.pilotOnly===true && p.pilotEveryMessage===true && job.pilotOnly===true && job.pilotEveryMessage===true && job.answers.reentry==='pilot-every-message')))),
   visitStatus:!visit?'absent':visit.created<(historical?at:now)-DAY?'expired':
     visit.created>at+30_000 || (visit.contact&&visit.contact!==contact)?'conflict':'matched'
 };
 if(!historical && code && !visit && job.requireRegisteredVisit!==false){
   const bucket=JSON.stringify(['late',location,target.id,provider,pilot,id]);
   const first=db.prepare('INSERT INTO ats_limits VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING expires').get(bucket,now+86400000) as {expires:number};
   if(now-first.expires+86400000<30000)return {decision:'review',reason:'registration-pending',retryAfter:5};
 }
 const result=evaluateInbound({...b,companyId:p.companyId},job,state);
 if(result.decision==='ignore')return ignore;
 const decision=result.decision==='eligible'?(handoff?'handoff':'claimed'):result.decision;
 const matched=result.attribution==='registered' && (!prior || (prior.campaign===r.campaign && prior.thread===thread));
 const variant=matched ? result.variant || 'U' : 'U';
 const recorded = saveInbound(r,variant,decision,result.code,matched?'registered':result.attribution==='none'?'none':'unverified');
 if (!recorded) return ignore;
 if(matched && !historical)db.prepare('UPDATE ats_visit SET contact=? WHERE campaign=? AND revision=? AND code=? AND pilot=? AND contact IS NULL')
   .run(contact,r.campaign,job.revision,result.code,pilot);
 if(decision==='handoff'){
  requireThat(matched&&handoff&&db.inTransaction,'Unverified external conversation.',403);
  if(!owned)db.prepare('INSERT INTO ats_owner VALUES(?,?,?,?,?,?)').run(location,contact,r.campaign,thread,'openclaw_inbound',at);
  return reserveHandoff(db,p,r,b,signedUntil,at,!!owned);
 }
 if(decision==='claimed' && pilotRestart)db.prepare("UPDATE ats_owner SET acquired=? WHERE location=? AND contact=? AND campaign=? AND thread=? AND owner='native_ghl'").run(at,location,contact,r.campaign,thread);
 else if(decision==='claimed')db.prepare('INSERT INTO ats_owner VALUES(?,?,?,?,?,?)').run(location,contact,r.campaign,thread,'native_ghl',at);
 return {decision,code:result.code,variant,reason:result.reason,campaignId:r.campaign,revision:job.revision,...(decision==='claimed' && pilotRestart?{pilotRestart:true,restartAgentId:approvedAgent}:{})};
}

function eventObject(kind: string, value: unknown): string {
 if (value !== undefined) {
  const type = field(value);
  if(APPOINTMENTS.includes(kind)||HANDOFFS.includes(kind)||kind==='paid'||kind==='refunded'){
   requireThat(type===eventObject(kind,undefined),'Conflicting provider object type.');
  }
  requireThat(/^[a-z][a-z0-9_-]{0,40}$/.test(type), 'Invalid outcome type.');
  return type;
 }
 if (APPOINTMENTS.includes(kind)) return 'appointment';
 if (HANDOFFS.includes(kind)) return 'handoff';
 if (kind === 'paid') return 'payment';
 if (kind === 'refunded') return 'refund';
 return kind;
}

const OUTCOME_EVIDENCE_SCHEMA = 'ats.outcome-evidence.v1';
const OUTCOME_EVIDENCE_KEYS = ['schema','companyId','locationId','campaignId','revision',
 'conversationId','contactId','eventId','source','kind','atMs','evidenceRef'] as const;
const OUTCOME_EVIDENCE_KEY_SET = new Set<string>(OUTCOME_EVIDENCE_KEYS);
const EVIDENCE_SOURCE = /^[a-z][a-z0-9_-]{0,31}$/;
const EVIDENCE_DIGEST = /^[0-9a-f]{64}$/;
function evidenceReferenceValue(value: unknown): value is string {
 return typeof value==='string' && value.length>0 && value===value.trim() &&
  value.length<256 && !/[\x00-\x1f]/.test(value);
}
type OutcomeEvidenceBindings = {
 company:string; location:string; campaignCompany:string; campaignLocation:string;
 campaign:string; campaignInput:string; revision:number|null;
 conversation:string; contact:string; event:string; provider:string; kind:string; atMs:number; now:number;
};
// Scoped evidence is required in addition to the legacy confirmed flag for new
// live qualified/assisted outcomes. Validation is fail-closed and never throws:
// malformed, missing, mismatched or stale evidence quarantines through review.
function outcomeEvidenceIssue(b:Input, x:OutcomeEvidenceBindings): string | null {
 try {
  const raw = b.evidence;
  if (raw === undefined) return 'missing-evidence';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'invalid-evidence';
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return 'invalid-evidence';
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== OUTCOME_EVIDENCE_KEYS.length ||
      keys.some(key => typeof key !== 'string' || !OUTCOME_EVIDENCE_KEY_SET.has(key)))
   return 'invalid-evidence';
  const evidence = raw as Record<string, unknown>;
  const eSchema = evidence.schema, eCompany = evidence.companyId, eLocation = evidence.locationId;
  const eCampaign = evidence.campaignId, eRevision = evidence.revision, eConversation = evidence.conversationId;
  const eContact = evidence.contactId, eEvent = evidence.eventId, eSource = evidence.source;
  const eKind = evidence.kind, eAt = evidence.atMs, eRef = evidence.evidenceRef;
  if (eSchema !== OUTCOME_EVIDENCE_SCHEMA) return 'invalid-evidence';
  if (![eCompany,eLocation,eCampaign,eConversation,eContact,eEvent].every(evidenceReferenceValue))
   return 'invalid-evidence';
  if (typeof eRevision !== 'number' || !Number.isSafeInteger(eRevision) || eRevision <= 0) return 'invalid-evidence';
  if (typeof eSource !== 'string' || !EVIDENCE_SOURCE.test(eSource)) return 'invalid-evidence';
  if (eKind !== 'qualified' && eKind !== 'assisted') return 'invalid-evidence';
  if (typeof eAt !== 'number' || !Number.isSafeInteger(eAt) || eAt <= 0) return 'invalid-evidence';
  if (typeof eRef !== 'string') return 'invalid-evidence';
  const separator = eRef.indexOf(':');
  if (separator <= 0) return 'invalid-evidence';
  const refSource = eRef.slice(0, separator), digest = eRef.slice(separator + 1);
  if (!EVIDENCE_SOURCE.test(refSource) || !EVIDENCE_DIGEST.test(digest) || refSource !== eSource)
   return 'invalid-evidence';
  const suppliedRevision = b.revision;
  if (eCompany !== x.company || eCompany !== x.campaignCompany ||
      eLocation !== x.location || eLocation !== x.campaignLocation || eCampaign !== x.campaign ||
      eCampaign !== x.campaignInput || eConversation !== x.conversation || eContact !== x.contact ||
      eEvent !== x.event || eSource !== x.provider || eKind !== x.kind || eAt !== x.atMs ||
      x.revision === null || eRevision !== x.revision ||
      (suppliedRevision !== undefined &&
       (typeof suppliedRevision !== 'number' || eRevision !== suppliedRevision)))
   return 'conflicting-evidence';
  if (x.atMs < x.now - 120_000 || x.atMs > x.now + 5_000) return 'stale-evidence';
  return null;
 } catch {
  return 'invalid-evidence';
 }
}

// The EVENT worker reads only the mapping for this scoped, claimed conversation.
// Recheck the same frozen deployment on receipt to catch a revocation during reads.
const closeFields=['destination','paymentSource','successEvent','price','terms'];
function mappedAnswers(job:Record<string,any>){
 const fields=job.goal==='close'?closeFields:job.goal==='qualify'
   ?['crmField','qualifyPositiveValues','qualifyDisqualifyingValues']:['destination','nextStep'];
 const answers=Object.fromEntries(fields.map(k=>[k,job.answers[k]]));
 if(!fields.slice(0,job.goal==='close'?fields.length:2).every(k=>typeof answers[k]==='string'&&answers[k].trim()))return;
 return answers;
}

// The old owner's claim is never restored. A refund can only use a payment
// already attributed to this conversation and this published install revision.
function priorSettlement(db:DB,p:Profile,c:Campaign,b:Input,transaction:string){
 const row=db.prepare(`SELECT a.amount,a.currency,a.atMs,e.data,r.* FROM ats_outcome a
   JOIN ats_run r ON r.campaign=a.campaign AND r.revision=a.revision
   JOIN ats_events e ON e.runId=r.id AND e.eventId=?
   WHERE a.location=? AND a.provider='ghl' AND a.event=? AND a.kind='paid' AND a.objectId=?
    AND a.campaign=? AND a.revision=? AND a.contact=? AND a.thread=? AND a.pilot=?`)
   .get('settlement:'+digest(transaction),c.location,'paid:'+transaction,transaction,c.id,b.revision,
        field(b.contactId),field(b.conversationId),cohort(b.pilot)) as (Run&{amount:number;currency:string;atMs:number;data:string})|undefined;
 if(!row||!jobAuthorized(p,c,row))return;
 const job=JSON.parse(row.job),receipt=JSON.parse(row.data);
 if(job.command!=='install'||job.revision!==b.revision||job.goal!=='close')return;
 const answers=mappedAnswers(job);
 if(!answers||!Number.isSafeInteger(receipt.entryAtMs)||receipt.entryAtMs>row.atMs)return;
 return {row,order:receipt.order,plan:{companyId:p.companyId,workspaceId:p.workspaceId,locationId:p.locationId,
  campaignId:c.id,revision:job.revision,pilot:job.pilotOnly,provider:'ghl',goal:job.goal,number:job.number,
  entryAtMs:receipt.entryAtMs,answers,settled:true}};
}

const settlementKeys=['schema','paymentSource','successEvent','transactionId','orderId','paidMinor','refundedMinor','createdMs','updatedMs'];
function settlementEvidence(b:Input,answers:Record<string,unknown>,now:number){
 const s=b.settlement as Input;
 if(!s||typeof s!=='object'||Array.isArray(s)||Object.keys(s).length!==settlementKeys.length||
   !settlementKeys.every(k=>Object.hasOwn(s,k))||s.schema!=='ats.settlement.v1'||b.provider!=='ghl'||b.currency!=='USD'||
   b.historical||b.recordOnly||b.reconciled||s.paymentSource!==answers.paymentSource||s.successEvent!==answers.successEvent||
   !evidenceReferenceValue(s.transactionId)||!evidenceReferenceValue(s.orderId))return;
 const {paidMinor,refundedMinor,createdMs,updatedMs}=s;
 if(typeof paidMinor!=='number'||typeof refundedMinor!=='number'||typeof createdMs!=='number'||typeof updatedMs!=='number'||
   ![paidMinor,refundedMinor,createdMs,updatedMs].every(Number.isSafeInteger)||paidMinor<=0||
   refundedMinor<0||refundedMinor>paidMinor||createdMs<=0||createdMs>updatedMs||updatedMs>now)return;
 const id=s.transactionId;
 if(b.kind==='paid' ? b.objectId!==id||b.relatedObjectId!==undefined||b.eventId!=='paid:'+id||
   b.amount!==paidMinor||b.atMs!==createdMs||b.eventVersion!==createdMs :
   b.objectId!=='refund:'+id||b.relatedObjectId!==id||b.eventId!=='refunded:'+id+':'+updatedMs||
   b.amount!==refundedMinor||b.atMs!==updatedMs||b.eventVersion!==updatedMs)return;
 return {id,order:digest(s.orderId),paidMinor,refundedMinor,createdMs,updatedMs};
}

function outcomeMapping(db:DB,p:Profile,c:Campaign,b:Input){
 const r=active(db,p,'c.prefix',c.prefix);
 if(!r||r.id!==c.live||r.campaign!==c.id)return;
 const job=JSON.parse(r.job);
 if(job.revision!==b.revision||!['guide','close','qualify'].includes(job.goal))return;
 // A historical message alone cannot authorize a new observation after release or takeover.
 // This lookup runs both when the producer reads its mapping and when it posts the result.
 if(!responderMatches(p,job))return;
 const owner=permitsNativeResponder(p)?'native_ghl':p.conversationResponder==='openclaw'?'openclaw_inbound':null;
 if(!owner)return;
 const row=db.prepare(`SELECT m.atMs FROM ats_message m JOIN ats_owner o
   ON o.location=m.location AND o.contact=m.contact AND o.campaign=m.campaign AND o.thread=m.thread
   AND o.owner=? AND o.acquired<=m.atMs
   WHERE m.location=? AND m.campaign=? AND m.revision=? AND m.contact=? AND m.thread=? AND m.pilot=?
    AND m.provider='ghl' AND m.decision=? AND (?=0 OR m.attribution='registered')
   ORDER BY m.atMs DESC,m.message DESC LIMIT 1`)
   .get(owner,c.location,c.id,b.revision,field(b.contactId),field(b.conversationId),cohort(b.pilot),
    owner==='native_ghl'?'claimed':'handoff',job.goal==='close'?1:0) as {atMs:number}|undefined;
 if(!row)return;
 const answers=mappedAnswers(job);
 if(!answers)return;
 return {companyId:p.companyId,workspaceId:p.workspaceId,locationId:p.locationId,campaignId:c.id,
   revision:job.revision,pilot:job.pilotOnly,provider:'ghl',goal:job.goal,number:job.number,entryAtMs:row.atMs,answers};
}

export function readOutcomeMapping(db:DB,p:Profile,b:Input){
 requirePilotContact(p,b);
 requireThat(b.schema==='ats.outcome-mapping.v1'&&b.locationId===p.locationId&&b.provider==='ghl'&&
   b.pilot===(p.pilotOnly===true)&&typeof b.revision==='number'&&Number.isSafeInteger(b.revision)&&b.revision>0,
   'Invalid observation scope.',403);
 const c=campaign(db,p,field(b.campaignId));
 if(b.settlementTransactionId!==undefined){
  const prior=priorSettlement(db,p,c,b,field(b.settlementTransactionId));
  if(prior)return {plan:prior.plan};
 }
 const plan=outcomeMapping(db,p,c,b);
 if(b.settlementTransactionId!==undefined)requireThat(plan?.goal==='close','No active close mapping.',409);
 requireThat(plan,'No active mapped observation for this conversation.',409);
 return {plan};
}

export function outcome(db:DB,p:Profile,b:Input){
 requirePilotContact(p,b);
 const contact=field(b.contactId),location=p.locationId,kind=field(b.kind),event=field(b.eventId),object=field(b.objectId);
 const now = Date.now(), at = providerTime(b.atMs,now), pilot = cohort(b.pilot), provider = providerName(b.provider);
 requireThat(b.locationId===location && b.pilot===(p.pilotOnly===true) && b.confirmed===true,'Missing provider evidence.');
 requireThat(OUTCOMES.includes(kind),'Unknown outcome.');
 requireThat(['historical','recordOnly','reconciled'].every(k=>b[k]===undefined||typeof b[k]==='boolean'),'Invalid event scope.');
 const lifecycle=[...HANDOFFS,'closed','released','opted-in'].includes(kind);
 requireThat(!lifecycle||provider==='ghl','Unsupported conversation owner.',403);
 const campaignId=field(b.campaignId);
 const c=db.prepare('SELECT * FROM ats_campaign WHERE company=? AND workspace=? AND location=? AND id=?')
   .get(p.companyId,p.workspaceId,location,campaignId) as Campaign|undefined;
 requireThat(c,'Unknown campaign.',404);
 const thread=field(b.conversationId);
 const objectType=eventObject(kind,b.objectType);
 const relatedObjectId=b.relatedObjectId===undefined?null:field(b.relatedObjectId);
 const eventVersion=b.eventVersion===undefined?null:b.eventVersion;
 requireThat(eventVersion===null || (typeof eventVersion==='number' && Number.isSafeInteger(eventVersion) && eventVersion>=0),
   'Invalid provider evidence version.');
 if(kind==='paid'||kind==='refunded') requireThat(Number.isSafeInteger(b.amount)&&Number(b.amount)>0&&/^[A-Z]{3}$/.test(field(b.currency)),'Expected a confirmed amount and currency.');
 const amount = kind==='paid'||kind==='refunded' ? Number(b.amount) : 0;
 const currency = amount ? String(b.currency) : '';
 const duplicate=db.prepare('SELECT * FROM ats_outcome WHERE location=? AND provider=? AND event=?').get(location,provider,event) as Input|undefined;
 if(duplicate){
  requireThat(b.revision===undefined||duplicate.revision===b.revision,'Conflicting provider revision.',409);
  const expected={campaign:c.id,thread,contact,kind,objectId:object,objectType,relatedObjectId,atMs:at,pilot,amount,currency,eventVersion};
  requireThat(Object.entries(expected).every(([k,v])=>duplicate[k]===v),'Conflicting provider event.',409);
  // Earlier accepted envelopes without a settlement remain idempotent.
  if(amount&&b.settlement!==undefined){
   const payment=priorSettlement(db,p,c,b,kind==='paid'?object:field(relatedObjectId));
   const s=payment&&settlementEvidence(b,payment.plan.answers,now);
   requireThat(payment&&s&&s.order===payment.order&&s.paidMinor===payment.row.amount&&
     s.createdMs===payment.row.atMs,'Conflicting settlement evidence.',409);
  }
  return {accepted:false,duplicate:true};
 }
 const pending=db.prepare('SELECT * FROM ats_outcome_review WHERE location=? AND provider=? AND event=?').get(location,provider,event) as Input|undefined;
 requireThat(!pending||(pending.campaign===c.id&&pending.kind===kind&&pending.pilot===pilot&&pending.atMs===at),
   'Conflicting review event.',409);

 const entry=db.prepare(`SELECT revision,atMs,variant,decision FROM ats_message
   WHERE location=? AND campaign=? AND contact=? AND thread=? AND atMs<=? AND pilot=?
    AND (decision IN ('claimed','handoff') OR (?=1 AND decision='record-only' AND attribution='registered'))
   ORDER BY atMs DESC,message DESC LIMIT 1`).get(location,c.id,contact,thread,at,pilot,lifecycle?0:1) as {revision:number;atMs:number;variant:string;decision:string}|undefined;
 const prior = db.prepare(`SELECT revision,variant,contact,campaign,thread,currency FROM ats_outcome
   WHERE location=? AND provider=? AND objectType=? AND objectId=? AND pilot=?
   ORDER BY atMs,event LIMIT 1`).get(location,provider,objectType,object,pilot) as {revision:number|null;variant:string;contact:string;campaign:string;thread:string;currency:string}|undefined;
 const relatedPayment = relatedObjectId && kind==='refunded'
   ? db.prepare(`SELECT revision,variant,contact,campaign,thread,currency FROM ats_outcome
       WHERE location=? AND provider=? AND objectId=? AND kind='paid' AND pilot=? ORDER BY atMs,event LIMIT 1`)
       .get(location,provider,relatedObjectId,pilot) as typeof prior : undefined;
 const owned = prior ?? relatedPayment;
 const revisionHint = entry?.revision ?? null;
 function review(reason: string) {
  db.prepare(`INSERT OR IGNORE INTO ats_outcome_review
    (location,provider,event,campaign,revision,kind,reason,atMs,observedAtMs,pilot,resolvedAtMs)
    VALUES(?,?,?,?,?,?,?,?,?,?,NULL)`).run(location,provider,event,c!.id,revisionHint,kind,reason,at,now,pilot);
  return {accepted:false,review:true};
 }
 if ([prior,relatedPayment].some(o=>o && (o.campaign!==c.id || o.contact!==contact || o.thread!==thread ||
    (amount>0&&o.currency!==currency)))) return review('conflicting-object');
 if (lifecycle && entry && entry.decision!=='record-only' && !b.historical && !b.recordOnly && !b.reconciled){
  const deployment=db.prepare('SELECT * FROM ats_run WHERE campaign=? AND revision=?').get(c.id,entry.revision) as Run|undefined;
  if(!deployment||!jobAuthorized(p,c,deployment))return review('account-changed');
  if(kind==='handoff' && entry.decision==='handoff' &&
      (c.live!==deployment.id || p.conversationResponder!=='openclaw' ||
       !responderMatches(p,JSON.parse(deployment.job)) || !ownsEscalation(db,p,deployment,contact,thread,at)))
   return review('unmatched-conversation');
  if(kind==='handoff-accepted'||kind==='handoff-resolved'){
   const handoff=db.prepare('SELECT state,contact,thread,changed FROM ats_handoff WHERE campaign=? AND id=?')
     .get(c.id,object) as {state:string;contact:string;thread:string;changed:number}|undefined;
   if(!handoff||handoff.contact!==contact||handoff.thread!==thread||handoff.changed>at||
      (kind==='handoff-accepted'?handoff.state!=='open'&&handoff.state!=='accepted':handoff.state==='resolved'))
    return review('unmatched-conversation');
  }
  if(kind==='handoff'){
   const handoff=db.prepare('SELECT state,contact,thread FROM ats_handoff WHERE campaign=? AND id=?')
     .get(c.id,object) as {state:string;contact:string;thread:string}|undefined;
   if(handoff&&handoff.contact===contact&&handoff.thread===thread&&handoff.state==='resolved')
    return review('unmatched-conversation');
  }
 }
 if (lifecycle && (!entry || entry.decision==='record-only' || (b.revision!==undefined&&b.revision!==entry.revision)))return review('unmatched-conversation');
 if(kind==='refunded'&&!relatedObjectId)return review('payment-pending');
 if (!entry && !owned) return review('unmatched-conversation');
 if (kind==='refunded' && relatedObjectId && !relatedPayment) return review('payment-pending');
 const latest=entry && db.prepare(`SELECT revision,variant FROM ats_message
   WHERE location=? AND campaign=? AND contact=? AND thread=? AND atMs BETWEEN ? AND ?
     AND decision IN ('claimed','handoff','record-only') AND attribution='registered' AND pilot=? AND revision=?
   ORDER BY atMs DESC,message DESC LIMIT 1`)
   .get(location,c.id,contact,thread,Math.max(entry.atMs,at-ATTRIBUTION_WINDOW),at,pilot,entry.revision) as {revision:number;variant:string}|undefined;
 const variant=owned?.variant ?? latest?.variant ?? 'U';
 const revision=owned?.revision ?? latest?.revision ?? entry?.revision ?? null;
 if(b.revision!==undefined&&b.revision!==revision)return review('conflicting-revision');
 let receipt:{runId:string;eventId:string;data:string}|undefined;
 if(amount){
  const frozen=db.prepare('SELECT * FROM ats_run WHERE campaign=? AND revision=?').get(c.id,revision) as Run|undefined;
  const job=frozen&&JSON.parse(frozen.job);
  if(job?.goal==='close'||(!frozen&&JSON.parse(c.answers).goal==='close')){
   if(!frozen||job.command!=='install'||!jobAuthorized(p,c,frozen)||b.revision!==revision||
      !db.prepare('SELECT 1 FROM ats_events WHERE runId=? AND eventId=?').get(frozen.id,gateKey(frozen,'deployment-open')))
    return review('conflicting-evidence');
   const answers=mappedAnswers(job);
   const s=answers&&settlementEvidence(b,answers,now);
   if(!s)return review('conflicting-evidence');
   if(kind==='paid'){
    const plan=outcomeMapping(db,p,c,b);
    if(prior||!plan||plan.goal!=='close'||plan.entryAtMs>at||s.refundedMinor===s.paidMinor||
       !closeFields.every(k=>plan.answers[k]===answers[k]))return review('conflicting-evidence');
    receipt={runId:frozen.id,eventId:'settlement:'+digest(s.id),
     data:JSON.stringify({order:s.order,entryAtMs:plan.entryAtMs})};
   }else{
    const payment=priorSettlement(db,p,c,b,s.id);
    if(!payment||payment.order!==s.order||payment.row.amount!==s.paidMinor||
       payment.row.atMs!==s.createdMs||payment.row.currency!==currency)return review('conflicting-evidence');
    const previous=db.prepare(`SELECT amount,atMs FROM ats_outcome WHERE location=? AND provider='ghl'
     AND pilot=? AND kind='refunded' AND relatedObjectId=? ORDER BY atMs DESC LIMIT 1`)
     .get(location,pilot,s.id) as {amount:number;atMs:number}|undefined;
    if(previous&&(at<=previous.atMs||amount<=previous.amount))return review('conflicting-evidence');
   }
  }else if(b.settlement!==undefined)return review('conflicting-evidence');
 }
 if(kind==='qualified'||kind==='assisted'){
  const issue=outcomeEvidenceIssue(b,{company:p.companyId,location,campaignCompany:c.company,
   campaignLocation:c.location,campaign:c.id,campaignInput:campaignId,revision,conversation:thread,
   contact,event,provider,kind,atMs:at,now});
  if(issue)return review(issue);
  // Old accepted events already returned above. A new backfill must never claim a fresh outcome.
  if(b.historical||b.recordOnly||b.reconciled)return review('unverified-backfill');
  const plan=outcomeMapping(db,p,c,b);
  if(!plan||plan.entryAtMs>at||provider!=='ghl'||objectType!==kind||
    (kind==='qualified')!==(plan.goal==='qualify'))return review('conflicting-evidence');
  const ref=(b.evidence as Input).evidenceRef as string;
  if((kind==='qualified'&&object!==contact)||event!==kind+':'+ref.slice(4))
   return review('conflicting-evidence');
 }
 const inserted=db.prepare(`INSERT OR IGNORE INTO ats_outcome
   (location,provider,event,objectType,objectId,relatedObjectId,campaign,revision,contact,thread,kind,variant,
    atMs,observedAtMs,amount,currency,pilot,eventVersion) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
   .run(location,provider,event,objectType,object,relatedObjectId,c.id,revision,contact,thread,
     kind,variant,at,now,amount,currency,pilot,eventVersion).changes;
 if(inserted) {
  if(receipt)db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)').run(receipt.runId,receipt.eventId,receipt.data,now);
  db.prepare('UPDATE ats_outcome_review SET resolvedAtMs=? WHERE location=? AND provider=? AND event=? AND campaign=? AND pilot=? AND resolvedAtMs IS NULL')
    .run(now,location,provider,event,c.id,pilot);
 }
 if(inserted && pilot===(p.pilotOnly===true?1:0) && b.historical!==true && b.recordOnly!==true && b.reconciled!==true){
  if(kind==='paid')withdrawPaidClaims(db,p,contact,c.id);
  const args=[location,contact,c.id,thread,at];
  if(kind==='handoff' && db.prepare(`UPDATE ats_owner SET
    owner=CASE WHEN owner IN ('suppressed','human-suppressed') THEN 'human-suppressed' ELSE 'human' END,
    acquired=? WHERE location=? AND contact=? AND campaign=? AND thread=? AND acquired<=?`).run(at,...args).changes)
   revokeHandoff(db,p,contact);
  const end:Record<string,string>={closed:'native_ghl',released:'human','opted-in':'suppressed'};
  const unresolved=db.prepare("SELECT 1 FROM ats_handoff WHERE campaign=? AND contact=? AND thread=? AND state!='resolved' AND (id<>? OR changed>?)")
    .get(c.id,contact,thread,object,at);
  if(kind==='closed'&&!unresolved && db.prepare("DELETE FROM ats_owner WHERE location=? AND contact=? AND campaign=? AND thread=? AND acquired<=? AND owner='openclaw_inbound'").run(...args).changes)
   revokeHandoff(db,p,contact);
  // START lifts only a stop the contact texted. A person's stop, or one with no source, stays.
  const liftable=kind!=='opted-in'||stopSource(db,location,contact)==='customer';
  // The two independent holds may be cleared in either order, never by one event.
  if(liftable&&(kind==='opted-in'||(kind==='released'&&!unresolved))){
   db.prepare("UPDATE ats_owner SET owner=?,acquired=? WHERE location=? AND contact=? AND campaign=? AND thread=? AND acquired<=? AND owner='human-suppressed'")
    .run(kind==='opted-in'?'human':'suppressed',at,...args);
  }
  if(liftable&&Object.hasOwn(end,kind)&&!unresolved)db.prepare('DELETE FROM ats_owner WHERE location=? AND contact=? AND campaign=? AND thread=? AND acquired<=? AND owner=?').run(...args,end[kind]);
 }
 return {accepted:!!inserted};
}

function dayStart(value: string, timeZone: string, after = false): number {
 requireThat(/^\d{4}-\d{2}-\d{2}$/.test(value),'Choose a valid date.');
 const parsed = Date.parse(value + 'T00:00:00Z');
 requireThat(Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0,10)===value,'Choose a valid date.');
 const minutes=fixedOffsetMinutes(timeZone);
 if(minutes!==null)return parsed+(after?DAY:0)-minutes*60000;
 const target = after ? new Date(parsed+DAY).toISOString().slice(0,10) : value;
 const local = new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',calendar:'iso8601',numberingSystem:'latn'});
 function inZone(stamp: number) {
  const entries=Object.fromEntries(local.formatToParts(stamp).map(part=>[part.type,part.value]));
  return entries.year.padStart(4,'0') + '-' + entries.month + '-' + entries.day;
 }
 // Resolve local midnight across offsets and DST, including days without midnight.
 let low = parsed - 2 * DAY, high = parsed + 3 * DAY;
 while (low < high) {
  const mid = Math.floor((low+high)/2);
  if (inZone(mid)<target) low=mid+1;
  else high=mid;
 }
 return low;
}

function reportTimeZone(value: unknown): string {
 if (typeof value !== 'string' || !value) return 'UTC';
 if(fixedOffsetMinutes(value)!==null)return value;
 try { return new Intl.DateTimeFormat('en',{timeZone:value}).resolvedOptions().timeZone; }
 catch { return 'UTC'; }
}

export function results(db:DB,c:Campaign,q:URLSearchParams){
 const revisions=db.prepare(`SELECT revision,json_extract(job,'$.answers.timeZone') AS timeZone
   FROM ats_run WHERE campaign=? AND json_extract(job,'$.command')='install' ORDER BY revision DESC`).all(c.id) as {revision:number;timeZone:string|null}[];
 const rawRevision=q.get('revision');
 const revision=rawRevision?Number(rawRevision):null;
 requireThat(revision===null || (/^[1-9][0-9]*$/.test(rawRevision!) && revisions.some(row=>row.revision===revision)),
   'Choose a saved revision.');
 const variant=q.get('variant')||null;
 requireThat(!variant || VARIANTS.some(value=>value===variant),'Choose a creative.');
 const selectedOutcome=q.get('outcome')||null;
 requireThat(!selectedOutcome || OUTCOMES.includes(selectedOutcome),'Choose an outcome status.');
 const cohortFilter=q.get('pilot');
 requireThat(cohortFilter===null || cohortFilter==='0' || cohortFilter==='1','Choose production or pilot results.');
 const pilot=cohortFilter==='1'?1:0;
 const current=db.prepare(`SELECT json_extract(job,'$.answers.timeZone') AS timeZone FROM ats_run
   WHERE campaign=? AND id=COALESCE(?,?)`).get(c.id,c.live,c.runId) as {timeZone:string|null}|undefined;
 const timeZone=reportTimeZone(revisions.find(row=>row.revision===revision)?.timeZone ??
   current?.timeZone ?? JSON.parse(c.answers).timeZone);
 const rawFrom=q.get('from'),rawTo=q.get('to');
 const from=rawFrom?dayStart(rawFrom,timeZone):0;
 const to=rawTo?dayStart(rawTo,timeZone,true):Date.now()+1;
 requireThat(from<to,'Choose a valid date range.');

 const args={campaign:c.id,location:c.location,revision,pilot,from,to,variant,outcome:selectedOutcome};
 const inbound=db.prepare(`SELECT
   COUNT(CASE WHEN attribution='registered' AND decision IN ('claimed','handoff','record-only') THEN 1 END) texts,
   COUNT(DISTINCT CASE WHEN attribution='registered' AND decision IN ('claimed','handoff','record-only') THEN contact END) leads,
   COUNT(CASE WHEN decision IN ('claimed','handoff','record-only') AND attribution IS NOT 'registered' THEN 1 END) unverified,
   COUNT(CASE WHEN decision='review' THEN 1 END) inboundReview,
   COUNT(CASE WHEN decision='follow-up' THEN 1 END) followUps,
   MAX(observedAtMs) lastReceived
   FROM ats_message WHERE campaign=@campaign AND location=@location AND pilot=@pilot AND atMs>=@from AND atMs<@to
     AND (@revision IS NULL OR revision=@revision) AND (@variant IS NULL OR variant=@variant)`);
 const traffic=db.prepare(`SELECT
   COUNT(CASE WHEN kind='view' THEN 1 END) pageViews,
   COUNT(CASE WHEN kind='tap' THEN 1 END) taps,
   COUNT(DISTINCT CASE WHEN kind='view' OR kind='tap' THEN revision||':'||code END) registeredVisits
   FROM ats_traffic WHERE campaign=@campaign AND pilot=@pilot AND observed>=@from AND observed<@to
     AND (@revision IS NULL OR revision=@revision) AND (@variant IS NULL OR substr(code,6,1)=@variant)`);

 // Pick the latest known state at the end of the selected reporting window.
 // Keep payment and refund objects separate, and deduplicate within a provider.
 const currentOutcomes=`WITH history AS (
   SELECT *,ROW_NUMBER() OVER (PARTITION BY provider,objectType,objectId
     ORDER BY atMs DESC,eventVersion DESC,event DESC) AS latest
   FROM ats_outcome WHERE location=@location AND campaign=@campaign AND pilot=@pilot AND atMs<@to
 ), windowed AS (
   SELECT * FROM history WHERE latest=1 AND atMs>=@from AND (@revision IS NULL OR revision=@revision)
     AND (@variant IS NULL OR variant=@variant) AND (@outcome IS NULL OR kind=@outcome)
 )`;
 const outcomes=db.prepare(currentOutcomes+`SELECT
   COUNT(DISTINCT CASE WHEN kind='qualified' THEN contact END) qualified,
   COUNT(CASE WHEN kind='assisted' THEN 1 END) assisted,
   COUNT(CASE WHEN kind IN ('booked','rescheduled','attended','no-show') THEN 1 END) bookings,
   COUNT(CASE WHEN kind='appointment-pending' THEN 1 END) pendingAppointments,
   COUNT(CASE WHEN kind='rescheduled' THEN 1 END) rescheduled,
   COUNT(CASE WHEN kind='canceled' THEN 1 END) canceled,
   COUNT(CASE WHEN kind='attended' THEN 1 END) attended,
   COUNT(CASE WHEN kind='no-show' THEN 1 END) noShows,
   COUNT(CASE WHEN kind='paid' THEN 1 END) sales,
   COUNT(CASE WHEN kind='refunded' THEN 1 END) refunds,
   COUNT(CASE WHEN kind IN ('handoff','handoff-accepted','handoff-resolved') THEN 1 END) handoffs,
   COUNT(CASE WHEN kind='handoff' THEN 1 END) pendingHandoffs,
   COUNT(CASE WHEN kind='handoff-accepted' THEN 1 END) acceptedHandoffs,
   COUNT(CASE WHEN kind='handoff-resolved' THEN 1 END) resolvedHandoffs,
   MAX(observedAtMs) lastReceived FROM windowed`);
 const money=db.prepare(currentOutcomes+`SELECT currency,
   SUM(CASE WHEN kind='paid' THEN amount ELSE 0 END) grossMinor,
   SUM(CASE WHEN kind='refunded' THEN amount ELSE 0 END) refundsMinor,
   SUM(CASE WHEN kind='paid' THEN amount ELSE -amount END) netMinor
   FROM windowed WHERE kind IN ('paid','refunded') AND currency<>'' GROUP BY currency ORDER BY currency`).all(args);
 const review=db.prepare(`SELECT reason,COUNT(*) count FROM ats_outcome_review
   WHERE campaign=@campaign AND location=@location AND pilot=@pilot AND resolvedAtMs IS NULL AND atMs>=@from AND atMs<@to
     AND (@revision IS NULL OR revision=@revision) AND (@outcome IS NULL OR kind=@outcome)
   GROUP BY reason ORDER BY reason`).all(args);
 const sync=db.prepare('SELECT provider,observedAtMs,state FROM ats_sync WHERE campaign=? AND pilot=? ORDER BY provider')
   .all(c.id,pilot) as {provider:string;observedAtMs:number;state:string}[];

 function count(creative:string|null) {
  const bindings={...args,variant:creative};
  const {lastReceived:lastInbound,...messages}=inbound.get(bindings) as Record<string,number|null>;
  const {lastReceived:lastOutcome,...counts}=outcomes.get(bindings) as Record<string,number|null>;
  return {
   counts:{...messages,...counts,...(traffic.get(bindings) as Record<string,number|null>)},
   lastReceived:Math.max(lastInbound||0,lastOutcome||0),
  };
 }
 const total=count(variant);
 const lastSync=Math.max(0,...sync.map(row=>row.observedAtMs||0));
 const iso=(stamp:number)=>stamp?new Date(stamp).toISOString():null;
 const observedTraffic=db.prepare('SELECT 1 FROM ats_traffic WHERE campaign=? AND pilot=? LIMIT 1').get(c.id,pilot);
 const approved=db.prepare(`SELECT json_extract(job,'$.answers.owner') AS owner FROM ats_run
   WHERE campaign=? AND (revision=? OR (? IS NULL AND id=COALESCE(?,?)))`)
   .get(c.id,revision,revision,c.live,c.runId) as {owner:string|null}|undefined;
 const handoffOwner=approved?.owner;
 return {
   totals:total.counts,
   rows:VARIANTS.filter(value=>!variant||value===variant).map(value=>({variant:value,...count(value).counts})),
   lastSync:iso(lastSync),lastEventReceived:iso(total.lastReceived),
   timeZone,revisions:revisions.map(row=>row.revision),pilot:!!pilot,money,review,
   trafficObserved:!!observedTraffic,
   handoffOwner:typeof handoffOwner==='string'?handoffOwner:'',
   sources:sync.map(row=>({provider:row.provider,state:row.state,observedAt:iso(row.observedAtMs)})),
 };
}
