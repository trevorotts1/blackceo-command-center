import {type DB,type Profile,requireThat,digest} from './store';
import {scope} from './service-auth';

const ttl=90000;
const subject=(p:Profile)=>digest(JSON.stringify([scope(p),p.pilotOnly,[...(p.pilotContactIds||[])].sort()]));

// Most urgent first. A campaign may report one issue per reason.
const inboundReasons=['stop-not-enforced','start-not-released','delivery_readback_missing','stop-unclear'];

export function reportRoutes(db:DB,p:Profile,b:Record<string,unknown>){
 const now=Date.now(),key=subject(p);
 const denied='Private route report does not match the installation.';
 requireThat(Array.isArray(b.routes)&&b.routes.length<=2000&&b.pilot===p.pilotOnly&&
  b.contactDigest===digest(JSON.stringify([...(p.pilotContactIds||[])].sort()))&&
  typeof b.observed==='number'&&Number.isSafeInteger(b.observed)&&Math.abs(now-b.observed)<=30000,denied,409);
 const old=db.prepare('SELECT observed FROM ats_routes WHERE subject=?').get(key) as {observed:number}|undefined;
 requireThat(!old||old.observed<b.observed,'Route report is out of order.',409);
 const routes=new Map<string,unknown>();
 for(const r of b.routes){
  requireThat(r&&typeof r.campaignId==='string'&&Number.isSafeInteger(r.revision)&&r.revision>0&&
   p.lines.includes(r.number)&&typeof r.prefix==='string'&&/^[A-Z0-9]{4}$/.test(r.prefix)&&
   !routes.has(r.campaignId)&&Number.isSafeInteger(r.expires)&&r.expires>now,denied,409);
  // A real campaign owned by another company/location/workspace is never a
  // valid route for this installation. Unknown synthetic ids stay accepted
  // for fixtures/forward route reports until they collide with a tenant row.
  const foreign=db.prepare('SELECT 1 FROM ats_campaign WHERE id=? AND (company<>? OR location<>? OR workspace<>?)')
   .get(r.campaignId,p.companyId,p.locationId,p.workspaceId);
  requireThat(!foreign,denied,409);
  routes.set(r.campaignId,[r.revision,r.number,r.prefix,r.expires]);
 }
 if(b.inboundIssues!==undefined){
  requireThat(Array.isArray(b.inboundIssues)&&b.inboundIssues.length<=2000*inboundReasons.length,denied,409);
  const seen=new Set<string>();
  for(const issue of b.inboundIssues){
   const route=issue&&routes.get(issue.campaignId) as unknown[]|undefined;
   requireThat(route&&Object.keys(issue).sort().join(',')==='campaignId,observed,reason,revision'&&
    inboundReasons.includes(issue.reason)&&issue.revision===route[0]&&
    Number.isSafeInteger(issue.observed)&&issue.observed>0&&issue.observed<=b.observed&&
    !seen.has(issue.campaignId+' '+issue.reason),denied,409);
   seen.add(issue.campaignId+' '+issue.reason);
  }
  // Held contacts, by the box's own campaign id. These need no route: a hold outlasts one.
  const held=b.held??[],named=new Set<string>();
  requireThat(Array.isArray(held)&&held.length<=2000,denied,409);
  for(const h of held){
   requireThat(h&&Object.keys(h).sort().join(',')==='campaignId,observed'&&typeof h.campaignId==='string'&&
     h.campaignId.length<=256&&Number.isSafeInteger(h.observed)&&h.observed>0&&h.observed<=b.observed&&
     !named.has(h.campaignId),denied,409);
   named.add(h.campaignId);
  }
  db.prepare('DELETE FROM ats_inbound_issue WHERE subject=?').run(key);
  const add=db.prepare('INSERT INTO ats_inbound_issue VALUES(?,?,?,?,?)');
  for(const issue of b.inboundIssues)add.run(key,issue.campaignId,issue.revision,issue.reason,issue.observed);
  for(const h of held)add.run(key,h.campaignId,0,'stop-held',h.observed);
 }
 db.prepare('INSERT OR REPLACE INTO ats_routes(subject,observed,data) VALUES(?,?,?)')
  .run(key,b.observed,JSON.stringify([...routes]));
 return {acknowledged:true};
}

export function requireRoute(db:DB,p:Profile,job:Record<string,unknown>){
 const now=Date.now();
 const row=db.prepare('SELECT data FROM ats_routes WHERE subject=? AND observed>?').get(subject(p),now-ttl) as {data:string}|undefined;
 const match=row&&new Map<string,unknown[]>(JSON.parse(row.data)).get(String(job.campaignId));
 requireThat(match&&match[0]===job.revision&&match[1]===job.number&&match[2]===job.prefix&&
  typeof match[3]==='number'&&match[3]>now,'Waiting for a current private receiver and matching SMS route.',409);
}

// One notice for the installation, whatever state its campaigns are in. A campaign that is not
// this company's, location's and workspace's own is never named.
export function heldNotice(db:DB,p:Profile){
 const rows=db.prepare("SELECT campaign FROM ats_inbound_issue WHERE subject=? AND reason='stop-held' ORDER BY campaign")
  .all(subject(p)) as {campaign:string}[];
 if(!rows.length)return;
 const find=db.prepare('SELECT prefix,answers FROM ats_campaign WHERE id=? AND company=? AND location=? AND workspace=?');
 const names=rows.flatMap(row=>{
  const c=find.get(row.campaign,p.companyId,p.locationId,p.workspaceId) as {prefix:string;answers:string}|undefined;
  return c?['“'+(JSON.parse(c.answers).offer||'New campaign')+'” (Priority Code '+c.prefix+')']:[];
 });
 return 'A customer’s text is on hold.'+(names.length?' Campaign: '+names.join(', ')+'.':' No campaign is live on that line.')+
  ' Your assistant is paused for that person and no automated texts will go to them. Open the conversation in your CRM to read it. Nothing else is needed to keep them safe.';
}

export function inboundIssue(db:DB,p:Profile,campaign:string,revision:number){
 const rows=(db.prepare('SELECT reason,observed FROM ats_inbound_issue WHERE subject=? AND campaign=? AND revision=?')
  .all(subject(p),campaign,revision) as {reason:string;observed:number}[])
  .filter(row=>inboundReasons.includes(row.reason))
  .sort((x,y)=>inboundReasons.indexOf(x.reason)-inboundReasons.indexOf(y.reason));
 return rows[0]&&{reason:rows[0].reason,observed:rows[0].observed,...(rows.length>1&&{more:true})};
}
