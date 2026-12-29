import {approvedRelease} from './release';
import {optedOut} from './optout.mjs';
import type Database from 'better-sqlite3';
import { getDb } from '@/lib/db';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { projectAdToText, reconcileSkill6PageTasks } from './board';

export type DB = Database.Database;
export type Answers = Record<string,string>;
export const NAME_POLICY_VERSION='2';
// Same reference grammar as the interview, renderer and phone helper.
const draftCode = /(?:^|[^\p{L}\p{N}_-])[a-z0-9]{4}-(?:[a-z0-9]-[a-z0-9_-]*|[abcdu]?(?![\p{L}\p{N}_]))/iu;
export type Profile = {
  // Server-only, covered by the release profile hash. SMS routing and thread
  // occupancy cannot select a business's conversation responder.
  conversationResponder?:'native_ghl'|'openclaw'|'crm_sender_pro';
  openclawAgentId?:string;
  enabled?:boolean; pilotEveryMessage?:boolean; pilotContactIds?:string[]; tenantId?:string; commandOrigin?:string; permissionRevision?:string;
  companyId:string; workspaceId:string; locationId:string; companyName:string; locationName:string;
  ownerSubject:string; ownerChatId:string; installationId:string; domain:string; lines:string[];
  calendars:{id:string;name:string;url:string}[]; guideBase:string; pilotOnly?:boolean; prefill?:Answers; publicBase:string;
};
export class Issue extends Error {
  constructor(message:string, public status=400){ super(message); }
}
export function requireThat(value:unknown, reason:string, status=400): asserts value {
  if (!value) throw new Issue(reason,status);
}
export function permitsNativeResponder(p:Profile){
  return Object.hasOwn(p,'conversationResponder') && p.conversationResponder==='native_ghl';
}
export function requireNativeResponder(p:Profile){
  requireThat(permitsNativeResponder(p),'Keep the existing conversation responder. Native automation is unavailable for this connection.',409);
}
export const digest=(v:string)=>createHash('sha256').update(v).digest('hex');
export const uid=()=>randomUUID();
export function validCalendars(value:unknown):value is {id:string;name:string;url:string}[]{
 if(!Array.isArray(value))return false;
 return value.every((x:any)=>x&&typeof x==='object'&&!Array.isArray(x)&&
  Object.keys(x).length===3&&['id','name','url'].every(k=>typeof x[k]==='string'&&x[k].length>0)&&
  safeHttps(x.url))&&new Set(value.map((x:any)=>x.id)).size===value.length;
}
export function profile(company:string):Profile {
  const rows:Profile[]=JSON.parse(process.env.AD_TO_TEXT_LOCATIONS||'[]');
  const reason='This business needs an active, dedicated connection.';
  requireThat(Array.isArray(rows)&&rows.length===1,reason,409);
  const p=rows[0];
  requireThat(p?.enabled===true&&p.companyId===company&&p.installationId===process.env.MC_INSTALLATION_ID&&
   [p.tenantId,p.companyId,p.locationId,p.workspaceId,p.installationId,p.ownerSubject,p.ownerChatId,p.permissionRevision,p.companyName,p.locationName]
    .every(v=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=256)&&
    !p.permissionRevision?.startsWith('setup-')&&
    typeof p.pilotOnly==='boolean' && (p.pilotEveryMessage===undefined || typeof p.pilotEveryMessage==='boolean') &&
    (p.pilotEveryMessage!==true || (p.pilotOnly===true && Array.isArray(p.pilotContactIds) && p.pilotContactIds.length===1)) &&
    (p.pilotOnly?(Array.isArray(p.pilotContactIds)&&p.pilotContactIds.length>0&&p.pilotContactIds.every(id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(id))):!p.pilotContactIds?.length)&&
    approvedRelease(p.pilotOnly,!!p.guideBase)&&p.ownerSubject!=='operator:api'&&
    p.commandOrigin&&safeHttps(p.commandOrigin)&&new URL(p.commandOrigin).origin===p.commandOrigin&&
    !new URL(p.commandOrigin).port&&['','/api/ad-to-text/guides'].includes(p.guideBase)&&
    p.domain&&safeHttps('https://'+p.domain)&&new URL('https://'+p.domain).hostname===p.domain&&
    safeHttps(p.publicBase)&&new URL(p.publicBase).origin+'/api/ad-to-text'===p.publicBase&&
    new URL(p.publicBase).hostname!==new URL(p.commandOrigin).hostname&&
    validCalendars(p.calendars)&&
    Array.isArray(p.lines)&&p.lines.length&&p.lines.every(x=>/^\+[1-9]\d{7,14}$/.test(x)),reason,409);
  return p;
}
export function boundOrigin(p:Profile,t:{tenantId:string;companyId:string;installationId:string;host:string;kind:string}){
 requireThat(p.commandOrigin&&t.kind==='self'&&p.tenantId===t.tenantId&&t.companyId===p.companyId&&
   t.installationId===p.installationId&&p.commandOrigin==='https://'+t.host,'Use your connected Command Center.',403);
 return new URL(p.commandOrigin);
}
export type Campaign = {
 id:string; company:string; location:string; workspace:string; prefix:string; revision:number;
 step:number; answers:string; status:string; runId:string|null; live:string|null; updated:number;
};
export type Run = {
 id:string; campaign:string; revision:number; status:string; job:string; stages:string;
 issue:string|null; bindings:string; kit:string; fence:string|null; untilMs:number; dirty:number; updated:number;
};
export function setup(db:DB=getDb()){
  db.exec(`
  CREATE TABLE IF NOT EXISTS ats_campaign (
    id TEXT PRIMARY KEY, company TEXT NOT NULL, location TEXT NOT NULL, workspace TEXT NOT NULL,
    prefix TEXT NOT NULL, revision INTEGER NOT NULL, step INTEGER NOT NULL, answers TEXT NOT NULL,
    status TEXT NOT NULL, runId TEXT, live TEXT, updated INTEGER NOT NULL, UNIQUE(location,prefix)
  );
  CREATE INDEX IF NOT EXISTS ats_owned ON ats_campaign(company,location,workspace,updated);
  -- A page path typed without its slash gets it on save; every other shape stays for Build to refuse.
  CREATE TRIGGER IF NOT EXISTS ats_path_slash AFTER UPDATE OF answers ON ats_campaign
  WHEN json_extract(NEW.answers,'$.path') GLOB '?*' AND json_extract(NEW.answers,'$.path') NOT GLOB '*[^a-zA-Z0-9_-]*'
  BEGIN UPDATE ats_campaign SET answers=json_set(NEW.answers,'$.path','/'||json_extract(NEW.answers,'$.path')) WHERE id=NEW.id; END;
  CREATE TABLE IF NOT EXISTS ats_run (
    id TEXT PRIMARY KEY, campaign TEXT NOT NULL REFERENCES ats_campaign(id), revision INTEGER NOT NULL,
    status TEXT NOT NULL, job TEXT NOT NULL, stages TEXT NOT NULL, issue TEXT,
    bindings TEXT NOT NULL DEFAULT '{}', kit TEXT NOT NULL DEFAULT '[]', fence TEXT, untilMs INTEGER DEFAULT 0,
    dirty INTEGER NOT NULL DEFAULT 1, updated INTEGER NOT NULL, UNIQUE(campaign,revision)
  );
  CREATE TABLE IF NOT EXISTS ats_stage (
    campaign TEXT NOT NULL, revision INTEGER NOT NULL,
    stagingId TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('staged','consumed','abandoned')),
    reservedRunId TEXT NOT NULL UNIQUE, visitScope TEXT NOT NULL UNIQUE,
    planDigest TEXT NOT NULL, fragmentDigest TEXT NOT NULL, answersDigest TEXT NOT NULL,
    job TEXT NOT NULL, fragment TEXT NOT NULL, approvals TEXT NOT NULL, capCents INTEGER NOT NULL,
    installationId TEXT NOT NULL, permissionRevision TEXT NOT NULL, ownerRef TEXT NOT NULL,
    ownerSessionSubject TEXT NOT NULL,
    candidatePointerRef TEXT NOT NULL, candidateGrantSha256 TEXT NOT NULL, candidateExpiresAt INTEGER NOT NULL,
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    stagingAuthorizationRef TEXT NOT NULL, stagingAuthorizationSignature TEXT NOT NULL,
    consumedAt INTEGER, consumedRun TEXT,
    abandonedAt INTEGER, abandonedBy TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS ats_stage_one_staged ON ats_stage(campaign,revision) WHERE state='staged';
  CREATE TABLE IF NOT EXISTS ats_events (
    runId TEXT NOT NULL, eventId TEXT NOT NULL, data TEXT NOT NULL, atMs INTEGER NOT NULL,
    PRIMARY KEY(runId,eventId)
  );
  CREATE TABLE IF NOT EXISTS ats_pair (company TEXT,owner TEXT,device TEXT,expires INTEGER,PRIMARY KEY(company,owner));
  CREATE TABLE IF NOT EXISTS ats_launch (
    company TEXT, eventId TEXT, campaign TEXT, hash TEXT UNIQUE, expires INTEGER, used INTEGER, ack INTEGER, owner TEXT, nonce TEXT, device TEXT, redeemer TEXT,
    PRIMARY KEY(company,eventId)
  );
  CREATE TABLE IF NOT EXISTS ats_asset (
    id TEXT PRIMARY KEY, campaign TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ats_asset_purpose (
    asset TEXT PRIMARY KEY REFERENCES ats_asset(id), purpose TEXT NOT NULL CHECK(purpose IN ('photo','art','mockup'))
  );
  CREATE TABLE IF NOT EXISTS ats_art (
    asset TEXT PRIMARY KEY REFERENCES ats_asset(id), campaign TEXT NOT NULL, variant TEXT NOT NULL, hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ats_visit (
    campaign TEXT, revision INTEGER, code TEXT, created INTEGER, contact TEXT, pilot INTEGER DEFAULT 0,
    PRIMARY KEY(campaign,revision,code)
  );
  CREATE TABLE IF NOT EXISTS ats_traffic (campaign TEXT,revision INTEGER,code TEXT,kind TEXT,observed INTEGER,pilot INTEGER,eventId TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS ats_view ON ats_traffic(campaign,revision,pilot,eventId) WHERE eventId IS NOT NULL;
  CREATE TABLE IF NOT EXISTS ats_outcome_review(location TEXT,provider TEXT,event TEXT,campaign TEXT,revision INTEGER,kind TEXT,reason TEXT,atMs INTEGER,observedAtMs INTEGER,pilot INTEGER,resolvedAtMs INTEGER,PRIMARY KEY(location,provider,event));
  CREATE TABLE IF NOT EXISTS ats_sync(campaign TEXT,provider TEXT,pilot INTEGER,observedAtMs INTEGER,cursor TEXT,state TEXT,PRIMARY KEY(campaign,provider,pilot));
  CREATE TABLE IF NOT EXISTS ats_message (
    location TEXT, message TEXT, campaign TEXT, revision INTEGER, contact TEXT, thread TEXT,
    code TEXT, variant TEXT, decision TEXT, atMs INTEGER, pilot INTEGER NOT NULL DEFAULT 0,
    observedAtMs INTEGER,provider TEXT NOT NULL DEFAULT 'ghl',attribution TEXT, PRIMARY KEY(location,provider,message)
  );
  CREATE INDEX IF NOT EXISTS ats_touch ON ats_message(campaign,contact,atMs);
  CREATE TABLE IF NOT EXISTS ats_responder_claim (
    id TEXT PRIMARY KEY, binding TEXT NOT NULL, subject TEXT NOT NULL, runId TEXT NOT NULL, expires INTEGER NOT NULL, consumed INTEGER
  );
  CREATE TABLE IF NOT EXISTS ats_responder_thread (
    subject TEXT PRIMARY KEY, binding TEXT NOT NULL, lastAt INTEGER NOT NULL, accepted INTEGER
  );
  CREATE TABLE IF NOT EXISTS ats_stop_source (location TEXT, contact TEXT, source TEXT NOT NULL,PRIMARY KEY(location,contact));
  CREATE TABLE IF NOT EXISTS ats_owner (
    location TEXT, contact TEXT, campaign TEXT, thread TEXT, owner TEXT, acquired INTEGER,
    PRIMARY KEY(location,contact)
  );
  CREATE TABLE IF NOT EXISTS ats_outcome (
    location TEXT, event TEXT, objectId TEXT, campaign TEXT, contact TEXT, kind TEXT, variant TEXT,
    atMs INTEGER, amount INTEGER, currency TEXT, pilot INTEGER, observedAtMs INTEGER,revision INTEGER,provider TEXT NOT NULL DEFAULT 'ghl',objectType TEXT,eventVersion INTEGER,thread TEXT,relatedObjectId TEXT,PRIMARY KEY(location,provider,event)
  );
  CREATE TABLE IF NOT EXISTS ats_transfer (
    id TEXT PRIMARY KEY, campaign TEXT, revision INTEGER, digest TEXT, expires INTEGER,
    state TEXT, receipt TEXT
  );
  CREATE TABLE IF NOT EXISTS ats_handoff (
    campaign TEXT,id TEXT,contact TEXT,thread TEXT,assignee TEXT,backup TEXT,state TEXT,opened INTEGER,due INTEGER,changed INTEGER,
    PRIMARY KEY(campaign,id)
  );
  CREATE TABLE IF NOT EXISTS ats_notice(id TEXT PRIMARY KEY,campaign TEXT,handoff TEXT,role TEXT,receipt TEXT);
  CREATE TABLE IF NOT EXISTS ats_routes (subject TEXT PRIMARY KEY, observed INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ats_inbound_issue (subject TEXT NOT NULL,campaign TEXT NOT NULL,revision INTEGER NOT NULL,reason TEXT NOT NULL,observed INTEGER NOT NULL,PRIMARY KEY(subject,campaign,revision,reason));
  CREATE TABLE IF NOT EXISTS ats_nonce (id TEXT PRIMARY KEY, expires INTEGER);
  CREATE TABLE IF NOT EXISTS ats_limits (bucket TEXT PRIMARY KEY,count INTEGER, expires INTEGER);
  `);
  return db;
}
export function campaign(db:DB,p:Profile,id:string){
 const c=db.prepare('SELECT * FROM ats_campaign WHERE id=? AND company=? AND location=? AND workspace=?')
   .get(id,p.companyId,p.locationId,p.workspaceId) as Campaign|undefined;
 requireThat(c,'This campaign is unavailable.',404);
 return c;
}
export function run(db:DB,id:string|null){
 return id ? db.prepare('SELECT * FROM ats_run WHERE id=?').get(id) as Run|undefined : undefined;
}
export function create(db:DB,p:Profile,answers:Answers={}){
 const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
 for (let n=0;n<16;n++){
  const prefix=Array.from(randomBytes(4),b=>alphabet[b%32]).join('');
  const id=uid();
  const initial={...p.prefill,domain:p.domain,path:'/text-'+prefix.toLowerCase(),line:p.lines.length===1?p.lines[0]:'',
    reentry:'once-per-campaign',...answers,namePolicyVersion:NAME_POLICY_VERSION};
  if(db.prepare("INSERT OR IGNORE INTO ats_campaign VALUES (?,?,?,?,?,1,0,?,'Draft',NULL,NULL,?)")
    .run(id,p.companyId,p.locationId,p.workspaceId,prefix,JSON.stringify(initial),Date.now()).changes) return campaign(db,p,id);
 }
 throw new Issue('Please try again. No campaign was created.',409);
}
export function syncBoard(db:DB,p:Profile){
 // Reconcile any missed Skill 6 page-task binding from durable IDs before the dirty projection.
 try { reconcileSkill6PageTasks(db,p); } catch { /* retry on next worker poll */ }
 const queue=db.prepare(`SELECT r.* FROM ats_run r JOIN ats_campaign c ON c.id=r.campaign
 WHERE c.company=? AND c.location=? AND c.workspace=? AND r.dirty=1 ORDER BY r.updated LIMIT 25`)
 .all(p.companyId,p.locationId,p.workspaceId) as Run[];
 for(const row of queue){
  try {
   db.transaction(()=>{
    const current=run(db,row.id)!;
    const job=JSON.parse(current.job);
    projectAdToText(db,{companyId:p.companyId,locationId:p.locationId,workspaceId:p.workspaceId,campaignId:row.campaign,
      revision:row.revision,runId:row.id,name:job.answers.offer,status:current.status,
      pageTaskId:JSON.parse(current.bindings).pageTaskId,stages:JSON.parse(current.stages),issue:current.issue || undefined});
    db.prepare('UPDATE ats_run SET dirty=0 WHERE id=?').run(row.id);
   }).immediate();
  } catch { /* Dirty flag persists. Rebuild the projection on next worker poll. */ }
 }
}
export function safeHttps(v:string){
 try {const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}
}
function exactValueLines(value:unknown){
 return (typeof value==='string'?value:'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
}
// Numeric offsets are stable for reporting, but cannot model changes to booking time.
export function fixedOffsetMinutes(zone:string):number|null {
 const match=/^([+-])([01][0-9]|2[0-3])(?::?([0-5][0-9]))?$/.exec(zone);
 return match ? (match[1]==='-'?-1:1)*(Number(match[2])*60+Number(match[3]||0)) : null;
}

export function validPlan(p:Profile,a:Answers){
 const keys:Record<string,string[]>={
  book:['calendarId','bookingLink'],qualify:['question','qualifyingAnswer','crmField','stage','nextStep'],
  guide:['price','nextStep','destination'],close:['price','terms','destination','paymentSource','successEvent']
 };
 requireThat(Object.hasOwn(keys,a.goal),'Choose a campaign goal.');
 for(const k of ['offer','audience','line','draft','reply','voice','objection','style','owner','backupOwner','founder','domain','path','facts','timeZone',...keys[a.goal]])
   requireThat(a[k]?.trim(),'Please fill in all the details for your goal.');
 requireThat(p.lines.includes(a.line)&&p.domain===a.domain&&/^\/[a-zA-Z0-9_-]+$/.test(a.path),'Choose a connected number and a valid page address.');
 requireThat(/^(?:[1-9]|10|custom)$/.test(a.style),'Choose a page design.');
 if(['3','6','custom'].includes(a.style)) requireThat(a.assetId,'Add your approved image first.');
 if(a.style==='8')requireThat(a.quote?.trim() && a.attribution?.trim() && a.quoteRights==='confirmed','Add an approved quote and its source.');
 if(a.goal==='book')requireThat(p.calendars.filter(x=>x.id===a.calendarId && x.url===a.bookingLink && safeHttps(x.url)).length===1,'Choose the calendar that matches your booking link.');
 if(['guide','close'].includes(a.goal))requireThat(safeHttps(a.destination),'Enter the secure link for your offer.');
 if(a.goal==='qualify' && (Object.hasOwn(a,'qualifyPositiveValues') || Object.hasOwn(a,'qualifyDisqualifyingValues'))){
  const positiveRaw:unknown=a.qualifyPositiveValues;
  requireThat(typeof positiveRaw==='string','Enter exact CRM values, one per line.');
  const positive=exactValueLines(positiveRaw);
  requireThat(positive.length>0,'Enter at least one exact value that counts as qualified.');
  requireThat(!positive.some(line=>/^\*+$/.test(line)),'Enter exact CRM values, one per line. A wildcard cannot count every answer.');
  const disqualifyingRaw:unknown=Object.hasOwn(a,'qualifyDisqualifyingValues')?a.qualifyDisqualifyingValues:undefined;
  requireThat(disqualifyingRaw===undefined||typeof disqualifyingRaw==='string','Enter exact CRM values, one per line.');
  requireThat(!exactValueLines(disqualifyingRaw).some(line=>/^\*+$/.test(line)),'Enter exact CRM values, one per line. A wildcard is not allowed.');
 }
 if(a.voice.toLowerCase()==='custom')requireThat(a.custom,'Describe your voice.');
 requireThat(!optedOut(a.draft),'Start with a greeting or question. This opening tells the system to stop texting.');
 requireThat(!/priority\s+code\s*:|\b[A-Z0-9]{4}-[A-Z]-/i.test(a.draft) && !draftCode.test(a.draft),'Leave the code out of your text. We add it for you.');
 requireThat(['repeat','once-per-campaign'].includes(a.reentry) || (a.reentry==='pilot-every-message' && p.pilotOnly===true && p.pilotEveryMessage===true && p.pilotContactIds?.length===1),'Choose when someone can start again.');
 if(/^[+-]/.test(a.timeZone)){
  requireThat(a.goal!=='book' && fixedOffsetMinutes(a.timeZone)!==null,'Choose your time zone.');
 }else{
  try{new Intl.DateTimeFormat('en',{timeZone:a.timeZone});}
  catch{throw new Issue('Choose your time zone.');}
 }
}
