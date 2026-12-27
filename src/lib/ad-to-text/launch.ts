import {scope,secretFor} from './service-auth';
import { createHmac } from 'node:crypto';
import {type DB,type Profile,campaign,create,requireThat,digest,uid} from './store';
import {type Body} from './jobs';
import {field} from './events';

type Ticket={company:string;eventId:string;campaign:string;expires:number;used:number|null;ack:number|null;device:string;owner:string;nonce:string;hash:string;redeemer:string|null};

// The ticket signature is bound to the registered installation, origin and owner.
// Only its SHA-256 digest is stored; the ticket itself is never persisted.
function ticketSignature(secret:string,p:Profile,origin:string,owner:string,t:Ticket){
 return t.nonce+'.'+createHmac('sha256',secret).update(JSON.stringify([
  p.installationId,p.companyId,p.locationId,p.workspaceId,origin,'/ad-to-text',owner,t.eventId,t.campaign,t.device,t.nonce,t.expires
 ])).digest('base64url');
}

// Verify a ticket without consuming it. Used before a portal grant is issued so
// a forged or cross-campaign launch fragment never reaches /api/authorize.
export function launchTicket(db:DB,p:Profile,ticket:string){
 const now=Date.now(),owner=digest(JSON.stringify([scope(p),p.ownerSubject,p.ownerChatId])),origin=p.commandOrigin;
 requireThat(typeof origin==='string'&&origin.length>0,'Use your connected Command Center.',403);
 const secret=secretFor(p,'LAUNCH');
 requireThat(secret && secret.length>=32,'Ask your assistant to connect private links.',409);
 const t=db.prepare('SELECT * FROM ats_launch WHERE company=? AND hash=? AND owner=? AND expires>?').get(p.companyId,digest(ticket),owner,now) as Ticket|undefined;
 requireThat(t&&ticket===ticketSignature(secret,p,origin,owner,t),'That launch link is unavailable or has expired.',410);
 return {campaignId:t.campaign,paired:!!t.device,used:t.used!==null};
}

// Insert a signed launch row. Shared by stock launch and portal-start so signing,
// hashing and stored fields stay identical.
function recordLaunch(db:DB,p:Profile,owner:string,secret:string,origin:string,t:Ticket){
 const signed=ticketSignature(secret,p,origin,owner,t);
 t.hash=digest(signed);
 db.prepare('INSERT INTO ats_launch(company,eventId,campaign,hash,expires,owner,nonce,device) VALUES(?,?,?,?,?,?,?,?)')
  .run(t.company,t.eventId,t.campaign,t.hash,t.expires,owner,t.nonce,t.device);
 return signed;
}

export function launch(db:DB,p:Profile,action:string,b:Body,origin:string){
 const now=Date.now(),owner=digest(JSON.stringify([scope(p),p.ownerSubject,p.ownerChatId]));
 // Never mint or redeem a ticket for an origin other than the registered Command Center.
 requireThat(origin===p.commandOrigin,'Use your connected Command Center.',403);
 const secret=secretFor(p,'LAUNCH');
 requireThat(secret && secret.length>=32,'Ask your assistant to connect private links.',409);
 const sign=(t:Ticket)=>ticketSignature(secret,p,origin,owner,t);
 const device=()=>digest(field(b.device));
 db.prepare('DELETE FROM ats_pair WHERE expires<=?').run(now);
 db.prepare('DELETE FROM ats_launch WHERE expires<?').run(now-7*86400000);
 if(action==='pair'){
  db.prepare("UPDATE ats_launch SET expires=? WHERE company=? AND owner=? AND used IS NULL AND expires>?").run(now,p.companyId,owner,now);
  if(b.enabled===true)db.prepare('INSERT OR REPLACE INTO ats_pair VALUES(?,?,?,?)').run(p.companyId,owner,device(),now+30*86400000);
  else db.prepare('DELETE FROM ats_pair WHERE company=? AND owner=? AND device=?').run(p.companyId,owner,device());
  return {ok:true};
 }
 const pair=db.prepare('SELECT device FROM ats_pair WHERE company=? AND owner=? AND expires>?').get(p.companyId,owner,now) as {device:string}|undefined;
 if(action==='pending'){
  if(device()!==pair?.device)return {paired:false};
  const t=db.prepare('SELECT * FROM ats_launch WHERE company=? AND owner=? AND device=? AND used IS NULL AND expires>? ORDER BY expires DESC LIMIT 1').get(p.companyId,owner,pair.device,now) as Ticket|undefined;
  return {paired:true,ticket:t?sign(t):undefined};
 }
 if(action==='exchange'){
  const token=field(b.ticket),hash=digest(token);
  const t=db.prepare("SELECT * FROM ats_launch WHERE company=? AND hash=? AND owner=? AND expires>?").get(p.companyId,hash,owner,now) as Ticket|undefined;
  requireThat(t && token===sign(t),'That launch link is unavailable or has expired.',410);
  if(t.device && (t.device!==device() || t.device!==pair?.device)){
   requireThat(t.used===null,'This link was already used.',410);
   requireThat(false,'Open this on your linked device or use the dashboard.',410);
  }
  const c=campaign(db,p,t.campaign);
  const redeemer=digest(device()+field(b.exchangeId));
  // One conditional UPDATE is the redemption. A concurrent second redeemer matches
  // no row and cannot also consume the ticket; the same tab may safely retry.
  const used=db.prepare(
   'UPDATE ats_launch SET used=COALESCE(used,?),redeemer=COALESCE(redeemer,?) WHERE company=? AND hash=? AND owner=? AND expires>? AND (used IS NULL OR redeemer=?)'
  ).run(now,redeemer,p.companyId,hash,owner,now,redeemer);
  requireThat(used.changes===1,'This link was already used.',410);
  return {campaignId:c.id,receipt:t.nonce};
 }
 if(action==='ack'){
  const c=campaign(db,p,field(b.campaignId));
  // A redeemed ticket may confirm the rendered step until the row is pruned: the
  // exchange already proved possession, so a slow first render still counts.
  if(b.step===c.step&&b.receipt)db.prepare("UPDATE ats_launch SET ack=? WHERE company=? AND owner=? AND campaign=? AND nonce=? AND used IS NOT NULL AND ack IS NULL").run(now,p.companyId,owner,c.id,field(b.receipt));
  return {ok:true};
 }
 if(action!=="ceo")requireThat(p.ownerChatId && field(b.chatId)===p.ownerChatId && b.private===true,'Use the private owner chat.',403);
 const event=digest(JSON.stringify([owner,action==="ceo"?"ceo":"dispatch",field(b.eventId)]));
 let t=db.prepare('SELECT * FROM ats_launch WHERE company=? AND owner=? AND eventId=?').get(p.companyId,owner,event) as Ticket|undefined;
 if(action==='opened')return {campaignId:t?.campaign,opened:!!t?.ack,expired:!!t&&t.expires<=now};
 if(!t){
  const latest=b.resumeLatest===true&&!b.campaignId?db.prepare(
    "SELECT id FROM ats_campaign WHERE company=? AND location=? AND workspace=? AND status!='Archived' ORDER BY updated DESC,id DESC LIMIT 1"
  ).get(p.companyId,p.locationId,p.workspaceId) as {id:string}|undefined:undefined;
  if(b.resumeLatest===true&&!b.campaignId&&!latest)return {url:origin+'/ad-to-text',opened:false,paired:false};
  const c=b.campaignId?campaign(db,p,field(b.campaignId)):latest?campaign(db,p,latest.id):create(db,p);
  t={company:p.companyId,owner,eventId:event,campaign:c.id,device:pair?.device||'',expires:now+120000,used:null,ack:null,nonce:uid(),hash:'',redeemer:null};
  recordLaunch(db,p,owner,secret,origin,t);
 }
 const fallback=origin+'/ad-to-text?campaignId='+encodeURIComponent(t.campaign);
 return {url:t.used||t.expires<=now||t.device?fallback:origin+'/ad-to-text#ticket='+sign(t),campaignId:t.campaign,opened:!!t.ack,paired:!!t.device};
}

// Internal server-only helper for portal-start: mint a fresh stock signed one-time
// ticket for an existing scoped campaign (never create) with a server-generated
// event id, the existing device pairing binding and the same expired-row cleanup.
export function launchForPortal(db:DB,p:Profile,campaignId:string){
 const now=Date.now(),owner=digest(JSON.stringify([scope(p),p.ownerSubject,p.ownerChatId]));
 const origin=p.commandOrigin;
 requireThat(typeof origin==='string'&&origin.length>0,'Use your connected Command Center.',403);
 const secret=secretFor(p,'LAUNCH');
 requireThat(secret && secret.length>=32,'Ask your assistant to connect private links.',409);
 const c=campaign(db,p,campaignId);
 db.prepare('DELETE FROM ats_pair WHERE company=? AND owner=? AND expires<=?').run(p.companyId,owner,now);
 db.prepare('DELETE FROM ats_launch WHERE company=? AND owner=? AND expires<?').run(p.companyId,owner,now-7*86400000);
 const pair=db.prepare('SELECT device FROM ats_pair WHERE company=? AND owner=? AND expires>?').get(p.companyId,owner,now) as {device:string}|undefined;
 const t:Ticket={company:p.companyId,owner,eventId:digest(JSON.stringify([owner,'portal',uid()])),campaign:c.id,device:pair?.device||'',expires:now+120000,used:null,ack:null,nonce:uid(),hash:'',redeemer:null};
 const ticket=recordLaunch(db,p,owner,secret,origin,t);
 return {ticket,campaignId:c.id,paired:!!t.device};
}
