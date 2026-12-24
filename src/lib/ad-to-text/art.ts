import {createHash} from 'node:crypto';
import {type DB,type Answers,requireThat} from './store';

export const variants=['A','B','C','D'];
export const artHash=(data:Buffer)=>createHash('sha256').update(data).digest('hex');

export function artSelections(db:DB,id:string,answers:Answers){
 const selected=new Set<string>();
 for(const variant of variants){
  const key=answers['art'+variant];
  if(!key)continue;
  const row=db.prepare('SELECT m.hash FROM ats_art m JOIN ats_asset a ON a.id=m.asset AND a.campaign=m.campaign WHERE m.campaign=? AND m.asset=? AND m.variant=?').get(id,key,variant) as {hash:string}|undefined;
  requireThat(row&&!selected.has(row.hash),'Use a different approved image for each of the four ads.');
  selected.add(row.hash);
 }
 return selected.size;
}

export function leasedArt(db:DB,job:{command:string;adoptionOnly?:boolean;campaignId:string;answers:Answers;approvals:{suppliedArt?:boolean}},variant:string){
 requireThat(job.command==='install'&&!job.adoptionOnly&&job.approvals.suppliedArt===true&&variants.includes(variant),'This ad is unavailable.',403);
 const row=db.prepare('SELECT a.data,m.hash FROM ats_asset a JOIN ats_art m ON a.id=m.asset AND a.campaign=m.campaign WHERE a.campaign=? AND a.id=? AND m.variant=?')
   .get(job.campaignId,job.answers['art'+variant],variant) as {data:Buffer;hash:string}|undefined;
 requireThat(row&&row.hash===artHash(row.data),'Reopen your approved images.',409);
 return {data:row.data.toString('base64'),sha256:row.hash};
}
