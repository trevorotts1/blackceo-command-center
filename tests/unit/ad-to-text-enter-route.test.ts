import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const ROUTE_PATH=path.join(ROOT,'central/src/app/api/enter/route.ts');
const ROUTE_SRC=fs.readFileSync(ROUTE_PATH,'utf8');
const CORE_IMPORT="import {db,read,open,seal,hash,hex,random,cookie,headers,origin,check} from '@/lib/core'";
assert.ok(ROUTE_SRC.includes(CORE_IMPORT),'route core import line changed; update this harness');

const TMP=fs.mkdtempSync(path.join(ROOT,'.tmp-enter-route-test-'));
const STUB=fs.readFileSync(path.join(ROOT,'tests/unit/ad-to-text-enter-route.stub.ts'),'utf8');
const stubPath=path.join(TMP,'core-stub.ts'); fs.writeFileSync(stubPath,STUB);
const patched=ROUTE_SRC.replace(CORE_IMPORT,'import {db,read,open,seal,hash,hex,random,cookie,headers,origin,check} from '+JSON.stringify(pathToFileURL(stubPath).href));
const routePath=path.join(TMP,'route.ts'); fs.writeFileSync(routePath,patched);
let route:any;
before(async()=>{route=await import(pathToFileURL(routePath).href)});
const GET:any=(...args:any[])=>route.GET(...args);
const POST:any=(request:any)=>route.POST(request);
after(()=>fs.rmSync(TMP,{recursive:true,force:true}));

type Row={installation:string;sealed:string;expires:number;active:boolean;epoch:number;installationEpoch:number};
type WallState={atsOrigin:string;queries:string[];rows:Map<string,Row>;openReturn:any;rand:number};
const state=()=>(globalThis as any).__enterWallTest as WallState;
function reset(){ (globalThis as any).__enterWallTest={atsOrigin:'https://pilot.test',queries:[],rows:new Map(),openReturn:{grant:{},campaignId:'ec6c5849-a320-4f8e-b23d-5a5e6b7c1575',ticket:''},rand:0}; return state(); }
function addRow(code:string,patch:Partial<Row>={}){const id=createHash('sha256').update(code).digest('hex');state().rows.set(id,{installation:'inst-1',sealed:'sealed',expires:Date.now()+60000,active:true,epoch:3,installationEpoch:3,...patch});return id}
function post(code:string|null,origin:string|null='https://pilot.test'){const h=new Headers({'content-type':'application/x-www-form-urlencoded'});if(origin!==null)h.set('origin',origin);return new Request('https://pilot.test/api/enter',{method:'POST',headers:h,body:code===null?'':'code='+code})}

test('GET /api/enter is a non-granting 405 with plain recovery text',async()=>{reset();const r=await GET();assert.equal(r.status,405);assert.equal(r.headers.get('allow'),'POST');assert.equal(await r.text(),'Go back to your Command Center and open it again.');assert.equal(state().queries.length,0)});
test('POST wrong Origin is refused before code lookup and does not consume the code',async()=>{reset();const code='1'.repeat(64);addRow(code);const r=await POST(post(code,'https://evil.example'));assert.equal(r.status,403);assert.equal(state().queries.length,0);assert.equal(state().rows.size,1)});
test('POST missing Origin is refused before code lookup',async()=>{reset();const code='1'.repeat(64);addRow(code);const r=await POST(post(code,null));assert.equal(r.status,403);assert.equal(state().queries.length,0);assert.equal(state().rows.size,1)});
test('POST invalid or missing code is refused without DB lookup',async()=>{reset();let r=await POST(post('not-a-code'));assert.equal(r.status,403);r=await POST(post(null));assert.equal(r.status,403);assert.equal(state().queries.length,0)});
test('POST same-origin valid code redeems once: 200 + __Host-ats cookie + session handoff HTML',async()=>{reset();const code='2'.repeat(64);addRow(code);const r=await POST(post(code));assert.equal(r.status,200);const ck=r.headers.get('set-cookie')||'';assert.match(ck,/^__Host-ats=/);assert.match(ck,/HttpOnly/i);assert.match(ck,/Secure/i);assert.match(ck,/SameSite=lax/i);const html=await r.text();assert.match(html,/sessionStorage\.setItem\("ats\.workspace"/);assert.match(html,/location\.replace\(target\)/);assert.match(html,/campaignId=ec6c5849-a320-4f8e-b23d-5a5e6b7c1575/);assert.equal(state().queries.length,2);assert.match(state().queries[0],/DELETE FROM launches l USING installations i WHERE l\.code_hash=\$1/);assert.match(state().queries[0],/i\.active AND l\.epoch=i\.epoch AND l\.expires>now\(\)/);assert.doesNotMatch(state().queries[0],/scope->>'origin'/);assert.match(state().queries[1],/INSERT INTO sessions/);assert.match(state().queries[1],/interval '8 hours'/);assert.match(ck,/Max-Age=28800/)});
test('POST reusing a redeemed code returns 403 and cannot open a second session',async()=>{reset();const code='3'.repeat(64);addRow(code);assert.equal((await POST(post(code))).status,200);const r=await POST(post(code));assert.equal(r.status,403);assert.equal(r.headers.get('set-cookie'),null);assert.equal(state().queries.length,3)});
test('POST expired, inactive and wrong-owner (inactive/epoch-mismatch) rows are refused',async()=>{reset();let code='4'.repeat(64);addRow(code,{expires:Date.now()-1000});assert.equal((await POST(post(code))).status,403);reset();code='5'.repeat(64);addRow(code,{active:false});assert.equal((await POST(post(code))).status,403);reset();code='6'.repeat(64);addRow(code,{installation:'other-owner-install',epoch:4,installationEpoch:3});assert.equal((await POST(post(code))).status,403);reset();code='7'.repeat(64);addRow(code,{installation:'other-owner-install'});state().rows.forEach(r=>{r.active=false});assert.equal((await POST(post(code))).status,403)});
test('POST URL origin different from ATS_ORIGIN is refused even with matching Origin header',async()=>{reset();const code='8'.repeat(64);addRow(code);const h=new Headers({'content-type':'application/x-www-form-urlencoded'});h.set('origin','https://pilot.test');const req=new Request('https://other.test/api/enter',{method:'POST',headers:h,body:'code='+code});const r=await POST(req);assert.equal(r.status,403);assert.equal(state().queries.length,0);assert.equal(state().rows.size,1)});
test('POST non-form content-type is refused before code lookup',async()=>{reset();const code='9'.repeat(64);addRow(code);const h=new Headers({'content-type':'application/json'});h.set('origin','https://pilot.test');const req=new Request('https://pilot.test/api/enter',{method:'POST',headers:h,body:JSON.stringify({code})});const r=await POST(req);assert.equal(r.status,403);assert.equal(state().queries.length,0);assert.equal(state().rows.size,1)});
