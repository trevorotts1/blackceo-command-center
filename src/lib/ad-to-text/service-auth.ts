import {createHmac,timingSafeEqual} from 'node:crypto';
import {type Profile,type DB,requireThat,digest} from './store';
import {actions,type Role} from './service-actions';

export function scope(p:Profile){
 return {origin:p.commandOrigin,installationId:p.installationId,tenantId:p.tenantId,companyId:p.companyId,
  locationId:p.locationId,workspaceId:p.workspaceId,permissionRevision:p.permissionRevision};
}
export function secretFor(p:Profile,role:Role){
 const rows=JSON.parse(process.env.AD_TO_TEXT_SERVICE_KEYS||'[]');
 const denied='Private service configuration unavailable.';
 requireThat(Array.isArray(rows)&&rows.length===1,denied,503);
 const record=rows[0];
 requireThat(Object.entries(scope(p)).every(([key,v])=>!!v&&record?.scope?.[key]===v),denied,503);
 const keys=(Object.keys(actions) as Role[]).map(k=>record?.keys?.[k]);
 requireThat(keys.every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)&&x!==process.env.MC_API_TOKEN)
  &&new Set(keys).size===keys.length,denied,503);
 return record.keys[role] as string;
}
export function authenticate(headers:Headers,p:Profile,role:Role,action:string,raw:string){
 const stamp=headers.get('x-ats-time')||'',sig=headers.get('x-ats-signature')||'';
 const denied='Service request refused.';
 requireThat(/^\d{10}$/.test(stamp)&&Math.abs(Date.now()-Number(stamp)*1000)<120000&&/^[a-f0-9]{64}$/.test(sig),denied,403);
 const expected=createHmac('sha256',secretFor(p,role)).update(['ats.v2',action,stamp,raw].join('\n')).digest();
 requireThat(timingSafeEqual(expected,Buffer.from(sig,'hex')),denied,403);
}
export function consume(db:DB,p:Profile,role:Role,b:Record<string,unknown>){
 const s=b.serviceScope as Record<string,unknown>|undefined;
 requireThat(typeof b.requestNonce==='string'&&/^[a-f0-9]{32}$/.test(b.requestNonce)
  &&Object.entries(scope(p)).every(([key,v])=>s?.[key]===v),'Service scope mismatch.',403);
 const now=Date.now(),key=digest(JSON.stringify([scope(p),role,b.requestNonce]));
 db.prepare('DELETE FROM ats_nonce WHERE expires<?').run(now);
 requireThat(db.prepare('INSERT OR IGNORE INTO ats_nonce VALUES(?,?)').run(key,now+241000).changes,'Duplicate request.',409);
 delete b.serviceScope;
 delete b.requestNonce;
}
