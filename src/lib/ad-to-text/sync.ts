import { type DB,type Profile,campaign,requireThat } from './store';
import type {Body} from './jobs';
import { field } from './events';

export function sync(db:DB,p:Profile,b:Body){
 const c=campaign(db,p,field(b.campaignId)),provider=field(b.provider);
 requireThat(b.locationId===p.locationId&&b.pilot===(p.pilotOnly===true)&&/^[a-z][a-z0-9_-]{0,31}$/.test(provider),'Choose the connected account.');
 const pilot=b.pilot?1:0;
 const prior=db.prepare('SELECT cursor,observedAtMs,state FROM ats_sync WHERE campaign=? AND provider=? AND pilot=?').get(c.id,provider,pilot) as {cursor:string|null}|undefined;
 if(b.action==='read')return prior||{cursor:null};
 requireThat(b.action==='advance' && (prior?.cursor??null)===b.previous && field(b.evidenceRef) && b.acknowledged===true && typeof b.state==='string' && ['ok','stale','blocked'].includes(b.state),'Read the current sync record first.',409);
 const next=b.state==='ok'?field(b.cursor):prior?.cursor||null;
 requireThat(b.state!=='ok'||next!==b.previous,'A fresh sync cursor is required.',409);
 db.prepare(`INSERT INTO ats_sync VALUES(?,?,?,?,?,?) ON CONFLICT(campaign,provider,pilot) DO UPDATE SET
 observedAtMs=CASE WHEN excluded.state='ok' THEN excluded.observedAtMs ELSE ats_sync.observedAtMs END,
 cursor=excluded.cursor,state=excluded.state`).run(c.id,provider,pilot,b.state==='ok'?Date.now():null,next,b.state);
 return {cursor:next};
}
