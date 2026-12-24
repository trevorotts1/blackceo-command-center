import {type DB,type Profile,requireThat,digest} from './store';
import {scope} from './service-auth';

const ttl=90000;
const subject=(p:Profile)=>digest(JSON.stringify([scope(p),p.pilotOnly,[...(p.pilotContactIds||[])].sort()]));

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
  routes.set(r.campaignId,[r.revision,r.number,r.prefix,r.expires]);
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
