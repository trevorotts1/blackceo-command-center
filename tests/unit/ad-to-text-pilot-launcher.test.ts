import './_isolated-db';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import * as releaseModule from '../../src/lib/ad-to-text/release';
import * as serviceActions from '../../src/lib/ad-to-text/service-actions';
import {loadGhlVerificationKey} from '../../src/lib/ad-to-text/signed-inbound';

// main() alone, with every check it calls stubbed: what each start mode hands to execve.
const source=fs.readFileSync(path.resolve(__dirname,'../../scripts/ad-to-text-pilot.cjs'),'utf8');
const main=source.slice(source.indexOf('function main()'),source.indexOf('try { main(); }'));

function start(mode:string,fail?:'pilot'|'signedHeld'){
  const calls:string[]=[];
  let open:boolean|undefined;
  let env:Record<string,string>|undefined;
  const step=<T>(name:string,value:T)=>()=>{calls.push(name);if(name===fail)throw new Error('Refused');return value;};
  const context=vm.createContext({
    process:{argv:['node','launcher',mode,'/board'],env:{INHERITED:'x'},execArgv:[],execPath:'/node',
      umask(){},chdir(){},getuid:()=>501,
      execve:(_node:string,_args:string[],e:Record<string,string>)=>{env={...e};}},
    check:(value:unknown)=>{if(!value)throw new Error('Refused');},
    path,cc:'/cc',port:'4087',phase:'',exists:()=>false,
    randomBytes:()=>Buffer.alloc(32,7),
    pilot:step('pilot',{}),
    environment:step('environment',{AD_TO_TEXT_ENABLED:'0',AD_TO_TEXT_STOP_BUILDS:'1'}),
    checkSource:step('checkSource',undefined),
    verifyBuild:step('verifyBuild',{}),
    verifyBinding:step('verifyBinding',undefined),
    signedHeld:(ctx:{open:boolean})=>{open=ctx.open;return step('signedHeld',{AD_TO_TEXT_ENABLED:'1',AD_TO_TEXT_STOP_BUILDS:'1'})();},
  });
  let refused=false;
  try{vm.runInContext(main+'\nmain();',context);}catch{refused=true;}
  return {env,calls,refused,open};
}

describe('ad-to-text pilot launcher start modes',()=>{
  it('keeps new builds paused when held',()=>{
    const {env,calls}=start('--start-signed-held');
    assert.equal(env?.AD_TO_TEXT_ENABLED,'1');
    assert.equal(env?.AD_TO_TEXT_STOP_BUILDS,'1');
    assert.ok(calls.includes('signedHeld'));
  });

  it('differs from held only in admitting new builds when open',()=>{
    const held=start('--start-signed-held'),open=start('--start-signed-open');
    assert.equal(open.env?.AD_TO_TEXT_ENABLED,'1');
    assert.equal(open.env?.AD_TO_TEXT_STOP_BUILDS,'0');
    assert.deepEqual(open.env,{...held.env,AD_TO_TEXT_STOP_BUILDS:'0'});
    assert.deepEqual(open.calls,held.calls);
    assert.equal(held.open,false);
    assert.equal(open.open,true);
  });

  it('stays paused and skips the signed packet when disabled',()=>{
    const {env,calls}=start('--start-disabled');
    assert.equal(env?.AD_TO_TEXT_ENABLED,'0');
    assert.equal(env?.AD_TO_TEXT_STOP_BUILDS,'1');
    assert.ok(!calls.includes('signedHeld'));
  });

  it('never starts when the installation or the signed release is refused',()=>{
    for(const fail of ['pilot','signedHeld'] as const){
      const result=start('--start-signed-open',fail);
      assert.ok(result.calls.includes(fail));
      assert.ok(result.refused);
      assert.equal(result.env,undefined);
    }
  });

  it('refuses an unknown mode before reading anything',()=>{
    const {env,calls,refused}=start('--start-open');
    assert.ok(refused);
    assert.equal(env,undefined);
    assert.deepEqual(calls,[]);
  });
});

// signedHeld() itself, with the launcher's own file checks, against a throwaway install on disk.
const between=(from:string,to:string)=>source.slice(source.indexOf(from),source.indexOf(to));
const launcher=new Function('fs','path','createHash','isDeepStrictEqual','cc','installedRevision','require','__filename','process','console',
  'const equal=isDeepStrictEqual;'+between('const hash =','function pilot(board)')+
  between('function signedHeld(','function checkSource()')+'return {signedHeld,phase:()=>phase};');

const goodKey={kid:'k1',algorithm:'Ed25519',active:true,publicKey:'public',expiresAt:4102444800};
type Json=Record<string,unknown>;
type Options={open?:boolean;who?:Json;services?:Json;keyring?:string|null;pointer?:boolean;keyMode?:number};

function signed(options:Options={}){
  const folder=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pilot-launcher-')));
  const board=path.join(folder,'board'),registration=path.join(board,'registration');
  fs.mkdirSync(registration,{recursive:true,mode:0o700});
  const write=(file:string,value:unknown,mode=0o600)=>{
    fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));
    fs.chmodSync(file,mode);
  };
  const scope={tenantId:'tenant-1234',companyId:'company-1',installationId:'install-1'};
  const who={workspaceId:'workspace-1',locationId:'location-1',pilotOnly:true,ownerName:'Owner',workspaceName:'Space',...options.who};
  const services:Json={permissionRevision:'rev-1',publicBase:'https://visits.example.test/api/ad-to-text',
    calendars:[],domain:'pages.example.test',pilotEveryMessage:true,...options.services};
  const {ownerName,workspaceName,...identity}:Json=who;
  const commandOrigin='https://cc.example.test',central='https://central.example.test';
  const profile:Json={...identity,...scope,commandOrigin,...services};
  const keys=Object.fromEntries(Object.keys(serviceActions.actions).map((role,i)=>[role,String(i).repeat(64)]));
  const locations=JSON.stringify([{...profile,enabled:true,guideBase:''}]);
  const serviceKeys=JSON.stringify([{scope:{origin:commandOrigin,...scope,workspaceId:who.workspaceId,
    locationId:who.locationId,permissionRevision:services.permissionRevision},keys}]);
  const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
  const pair=generateKeyPairSync('ed25519');
  const release=JSON.stringify({centralOrigin:central,schema:'ats.release.v1',channel:'pilot',profileHash:digest(locations),
    serviceHash:digest(serviceKeys),ccRevision:'a'.repeat(40),onboardingRevision:'b'.repeat(40),recordHash:'c'.repeat(64),guideHash:''});
  write(path.join(folder,'pilot-services.json'),services);
  write(path.join(folder,'release-public.pem'),pair.publicKey.export({type:'spki',format:'pem'}) as string);
  write(path.join(registration,'command-center.env'),'RAW\n');
  write(path.join(registration,'profile-fields.json'),profile);
  write(path.join(registration,'pilot-roster.json'),[profile]);
  write(path.join(registration,'signed-server.json'),{AD_TO_TEXT_CENTRAL_ORIGIN:central,AD_TO_TEXT_ENABLED:'1',
    AD_TO_TEXT_STOP_BUILDS:'1',AD_TO_TEXT_LOCATIONS:locations,AD_TO_TEXT_SERVICE_KEYS:serviceKeys,
    AD_TO_TEXT_RELEASE:release,AD_TO_TEXT_RELEASE_SIGNATURE:sign(null,Buffer.from(release),pair.privateKey).toString('base64')});
  write(path.join(registration,'folder-operator.key'),'f'.repeat(64)+'\n');
  write(path.join(registration,'pilot-central-origin.txt'),central+'\n');
  write(path.join(registration,'vercel-preview.key'),'synthetic-preview-key-123456\n');
  const keyring=path.join(folder,'ghl-keys.json');
  if(options.keyring!==null)write(keyring,options.keyring??JSON.stringify({keys:{k1:goodKey}}),options.keyMode);
  if(options.pointer!==false)write(path.join(registration,'ghl-keyring-path.txt'),keyring+'\n');

  const warnings:string[]=[];
  const run=launcher(fs,path,createHash,isDeepStrictEqual,'/x/cc',
    (dir:string)=>dir==='/x/cc'?'a'.repeat(40):'b'.repeat(40),
    ()=>({require:(id:string)=>id.endsWith('service-actions.ts')?serviceActions:releaseModule}),
    'launcher',process,{error:(message:string)=>warnings.push(message)});
  const before={...process.env};
  let result:Record<string,string>|undefined;
  try{
    result=run.signedHeld({board,folder,settings:{CC_PUBLIC_URL:commandOrigin},visits:'visits.example.test',
      who,scope,raw:'RAW\n',open:options.open===true},{},{source_sha:'a'.repeat(40)});
  }catch{}
  finally{
    for(const name of Object.keys(process.env))if(!(name in before))delete process.env[name];
    fs.rmSync(folder,{recursive:true,force:true});
  }
  return {result,phase:run.phase() as string,warnings,keyring};
}

describe('ad-to-text pilot launcher signed path',()=>{
  it('accepts pilotEveryMessage from services and conversationResponder from identity or both',()=>{
    for(const options of [{who:{conversationResponder:'openclaw'}},
      {services:{conversationResponder:'native_ghl'}},
      {who:{conversationResponder:'crm_sender_pro'},services:{conversationResponder:'crm_sender_pro'}}]){
      for(const open of [false,true]){
        const {result,phase,keyring}=signed({...options,open});
        assert.ok(result,phase);
        assert.equal(result.AD_TO_TEXT_STOP_BUILDS,'1');
        assert.equal(result.AD_TO_TEXT_GHL_KEYRING,keyring);
      }
    }
  });

  it('keeps the services allow-list closed and refuses bad or conflicting values',()=>{
    for(const options of [{services:{extra:true}},
      {services:{pilotEveryMessage:'true'}},
      {services:{conversationResponder:'someone-else'}},
      {who:{conversationResponder:'someone-else'}},
      {who:{conversationResponder:'openclaw'},services:{conversationResponder:'native_ghl'}},
      {who:{pilotEveryMessage:false}}]){
      const {result,phase}=signed(options);
      assert.equal(result,undefined,JSON.stringify(options));
      assert.equal(phase,'paired release and registered profile');
    }
  });

  it('refuses open without a readable keyring, and still starts held without one',()=>{
    for(const options of [{pointer:false},{keyring:null},{keyring:'not json'},{keyring:'{}'},{keyMode:0o644}]){
      const open=signed({...options,open:true});
      assert.equal(open.result,undefined,JSON.stringify(options));
      assert.equal(open.phase,'GHL verification keyring');
      const held=signed(options);
      assert.ok(held.result,held.phase);
      assert.ok(!('AD_TO_TEXT_GHL_KEYRING' in held.result));
      assert.equal(held.warnings.length,1);
    }
  });

  it('refuses open on an empty, expired or unusable keyring; held passes the file through',()=>{
    for(const keys of [{},{k1:{...goodKey,expiresAt:1}},{k1:{...goodKey,active:false}},
      {k1:{...goodKey,algorithm:'RSA'}},{k2:goodKey}]){
      const keyring=JSON.stringify({keys});
      assert.equal(signed({keyring,open:true}).result,undefined,keyring);
      const held=signed({keyring});
      assert.equal(held.result?.AD_TO_TEXT_GHL_KEYRING,held.keyring,keyring);
    }
  });

  // The launcher repeats the server's record rules; this fails if they drift apart.
  it('judges a key record the way loadGhlVerificationKey does',()=>{
    const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'pilot-keys-')),'keys.json');
    for(const record of [goodKey,{...goodKey,expiresAt:1},{...goodKey,expiresAt:'4102444800'},
      {...goodKey,active:'true'},{...goodKey,publicKey:''},{...goodKey,algorithm:'RSA'},{...goodKey,kid:'k9'}]){
      const keyring=JSON.stringify({keys:{k1:record}});
      fs.writeFileSync(file,keyring);
      process.env.AD_TO_TEXT_GHL_KEYRING=file;
      const server=loadGhlVerificationKey('k1')!==null;
      delete process.env.AD_TO_TEXT_GHL_KEYRING;
      assert.equal(!!signed({keyring,open:true}).result,server,keyring);
    }
    fs.rmSync(path.dirname(file),{recursive:true,force:true});
  });
});
