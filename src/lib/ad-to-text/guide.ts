import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readFile} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {Readable} from 'node:stream';
import {Issue,digest,requireThat} from './store';
import scripts from '@/components/ad-to-text/interview.json';

const hashes=new Map<string,string>();
export async function guide(name:string,range:string|null){
 const root=process.env.AD_TO_TEXT_GUIDE_LIBRARY;
 const clips=[...scripts.steps,...scripts.alternateDestination];
 const match=/^([a-z]+)\.(mp4|jpg|vtt)$/.exec(name);
 const script=clips.find(x=>x.id===match?.[1]);
 const missing='This clip is unavailable. Read the written guide.';
 requireThat(root&&isAbsolute(root)&&match&&script,missing,404);
 try{
  const raw=await readFile(join(root,'manifest.json'),'utf8');
  requireThat(digest(raw)===JSON.parse(process.env.AD_TO_TEXT_RELEASE||'{}').guideHash,missing,404);
  const manifest=JSON.parse(raw);
  const clip=manifest.clips?.[script.id],ext=match[2],file=clip?.files?.[ext],path=join(root,name);
  requireThat(manifest.schema==='ad-to-text.guide-library.v1'&&manifest.state==='approved'&&manifest.scriptRevision==='r2'&&
    manifest.model==='happywan/video'&&manifest.authorizationRef&&manifest.presenterRevision&&clips.every(x=>manifest.clips[x.id]?.state==='approved')&&
    clip.authorizationRef===manifest.authorizationRef&&clip.reviewRef&&clip.scriptSha256===digest(script.script)&&file,missing,404);
  const stat=await lstat(path);
  requireThat(stat.isFile()&&stat.size===file.bytes&&stat.size>0&&stat.size<=125829120,missing,404);
  const key=[path,stat.ino,stat.ctimeMs,stat.size].join('|');
  if(!hashes.has(key)){
   const hash=createHash('sha256');
   for await (const chunk of createReadStream(path))hash.update(chunk);
   if(hashes.size>=52)hashes.clear();
   hashes.set(key,hash.digest('hex'));
  }
  requireThat(hashes.get(key)===file.sha256,missing,404);
  const m=range?/^bytes=(\d+)-(\d*)$/.exec(range):null;
  const start=m?Number(m[1]):0,end=m?.[2]?Math.min(Number(m[2]),stat.size-1):stat.size-1;
  if((range&&!m)||start>end)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+stat.size}});
  const stream=Readable.toWeb(createReadStream(path,{start,end}));
  const headers=new Headers({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
   'Accept-Ranges':'bytes','Content-Length':String(end-start+1),'Content-Type':ext==='mp4'?'video/mp4':ext==='jpg'?'image/jpeg':'text/vtt; charset=utf-8'});
  if(m)headers.set('Content-Range','bytes '+start+'-'+end+'/'+stat.size);
  return new Response(stream as ReadableStream<Uint8Array>,{headers,status:m?206:200});
 }catch{throw new Issue(missing,404);}
}
