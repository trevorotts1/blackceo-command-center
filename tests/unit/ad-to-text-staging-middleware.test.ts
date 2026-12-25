import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { NextRequest } from 'next/server';
import { middleware } from '../../src/middleware';
const HOST='stage-mw.test.example'; const ORIGIN='https://'+HOST;
const ISS='https://access.stage.test.example'; const AUD='stage-mw-audience'; const KID='stage-mw-kid'; const EMAIL='trevor@blackceo.com';
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...pair.publicKey.export({format:'jwk'}),kid:KID,alg:'RS256'};
const b64=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString('base64url');
function jwt(email=EMAIL){const h=b64({alg:'RS256',kid:KID}); const b=b64({iss:ISS,sub:'stage-mw-sub',aud:[AUD],exp:Math.floor(Date.now()/1000)+600,email}); const s=sign('RSA-SHA256',Buffer.from(h+'.'+b),pair.privateKey).toString('base64url'); return h+'.'+b+'.'+s;}
const registration={tenantId:'stage-mw-tenant',companyId:'stage-mw-company',installationId:'stage-mw-install',kind:'self',issuer:ISS,audience:AUD,subjects:[EMAIL],allowedEmails:[EMAIL]};
let saved:any={}; let origFetch:any;
test.before(()=>{ for(const k of ['AD_TO_TEXT_ISOLATED_HOST','AD_TO_TEXT_PILOT_ONLY','AD_TO_TEXT_ENABLED','CC_PUBLIC_URL','MC_TENANT_ID','MC_COMPANY_ID','MC_INSTALLATION_ID','MC_TENANT_REGISTRY_JSON']) saved[k]=process.env[k];
 Object.assign(process.env,{AD_TO_TEXT_ISOLATED_HOST:'1',AD_TO_TEXT_PILOT_ONLY:'1',AD_TO_TEXT_ENABLED:'0',CC_PUBLIC_URL:ORIGIN,MC_TENANT_ID:'stage-mw-tenant',MC_COMPANY_ID:'stage-mw-company',MC_INSTALLATION_ID:'stage-mw-install',MC_TENANT_REGISTRY_JSON:JSON.stringify({[HOST]:registration})});
 origFetch=globalThis.fetch; globalThis.fetch=(async()=>new Response(JSON.stringify({keys:[jwk]}),{status:200,headers:{'content-type':'application/json'}})) as any; });
test.after(()=>{ globalThis.fetch=origFetch; for(const k of Object.keys(saved)){ if(saved[k]===undefined) delete process.env[k]; else process.env[k]=saved[k]; } });
function req(method:string, path:string, token=jwt()){ return new NextRequest(ORIGIN+path,{method,headers:{host:HOST,'cf-access-jwt-assertion':token,origin:ORIGIN,'sec-fetch-site':'same-origin','content-type':'application/json'},body:method==='POST'?JSON.stringify({}):undefined}); }
test('isolated middleware allows exact POST /api/ad-to-text/stage with verified Access at ENABLED=0 but still closes other paths',async()=>{
 const ok=await middleware(req('POST','/api/ad-to-text/stage')); assert.notEqual(ok.status,404); assert.ok(ok.headers.get('x-middleware-next') === '1' || ok.status===200, 'stage should pass to handler');
 const other=await middleware(req('POST','/api/ad-to-text/other')); assert.equal(other.status,404);
 const delStage=await middleware(req('DELETE','/api/ad-to-text/stage')); assert.notEqual(delStage.status,404); assert.ok(delStage.headers.get('x-middleware-next') === '1' || delStage.status===200, 'DELETE signed abandon must stay reachable preactivation');
 const getStage=await middleware(req('GET','/api/ad-to-text/stage')); assert.equal(getStage.status,404);
 const noAccess=await middleware(new NextRequest(ORIGIN+'/api/ad-to-text/stage',{method:'POST',headers:{host:HOST}})); assert.equal(noAccess.status,404);
});
