import './_isolated-db';
import {describe,it,before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawn,spawnSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import * as releaseModule from '../../src/lib/ad-to-text/release';
import * as serviceActions from '../../src/lib/ad-to-text/service-actions';
import {loadGhlVerificationKey} from '../../src/lib/ad-to-text/signed-inbound';

// main() alone, with every check it calls stubbed: what each start mode hands to execve.
const source=fs.readFileSync(path.resolve(__dirname,'../../scripts/ad-to-text-pilot.cjs'),'utf8');
const main=source.slice(source.indexOf('function main()'),source.indexOf('try { main(); }'));

function start(mode:string,fail?:'pilot'|'signedHeld',held:'lock'|'blocked'|''=''){
  const calls:string[]=[];
  let open:boolean|undefined;
  let env:Record<string,string>|undefined;
  const step=<T>(name:string,value:T)=>()=>{calls.push(name);if(name===fail)throw new Error('Refused');return value;};
  const context=vm.createContext({
    process:{argv:['node','launcher',mode,'/board'],env:{INHERITED:'x'},execArgv:[],execPath:'/node',
      umask(){},chdir(){},getuid:()=>501,
      execve:(_node:string,_args:string[],e:Record<string,string>)=>{env={...e};}},
    check:(value:unknown)=>{if(!value)throw new Error('Refused');},
    path,cc:'/cc',port:'4087',phase:'',
    exists:(file:string)=>held==='blocked'&&file.endsWith('blocked.json'),
    noLiveHolder:()=>held!=='lock',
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

  it('never starts over a held lock or a blocked board',()=>{
    for(const held of ['lock','blocked'] as const){
      const result=start('--start-signed-held',undefined,held);
      assert.ok(result.refused,held);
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

// The leftover lock of a crashed server, judged by the launcher's own helpers and pilot().
// The tests use an unused port in place of the pilot's, so they never touch a running pilot.
const PILOT_PORT="const port = '4087';";
const crashed=new Function('fs','path','createHash','isDeepStrictEqual','cc','require','process','spawnSync','port','Atomics',
  'const equal=isDeepStrictEqual;'+between('const hash =','function environment(').replace(PILOT_PORT,'')+
  between('function verifyBinding(','function installedRevision(')+
  'return {noLiveHolder,pilot,verifyBinding,phase:()=>phase};');
let idle='';
const freePort=async()=>{
  const probe=net.createServer();
  const port=await new Promise<number>(done=>probe.listen(0,'127.0.0.1',()=>done((probe.address() as net.AddressInfo).port)));
  await new Promise(done=>probe.close(done));
  return String(port);
};
const load=({proc=process as unknown,spawner=spawnSync as unknown,port=idle,atomics=Atomics as unknown}={})=>
  crashed(fs,path,createHash,isDeepStrictEqual,'/x/cc',require,proc,spawner,port,atomics);
const real=()=>load();
const temp=()=>fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pilot-lock-')));
const deadPid=()=>spawnSync(process.execPath,['-e','']).pid!;
const lockFile=(dir:string,content:string,mode=0o600)=>{
  const file=path.join(dir,'mission-control.lock');
  fs.writeFileSync(file,content);
  fs.chmodSync(file,mode);
  return file;
};

describe('ad-to-text pilot launcher leftover lock',()=>{
  before(async()=>{idle=await freePort();});

  it('allows no lock, an empty old one, or one whose process is provably gone',()=>{
    const dir=temp();
    assert.equal(real().noLiveHolder(path.join(dir,'mission-control.lock')),true);
    const file=lockFile(dir,deadPid()+'\n');
    assert.equal(real().noLiveHolder(file),true);
    assert.ok(fs.existsSync(file),'the launcher deletes nothing');
    assert.equal(real().noLiveHolder(lockFile(dir,'')),true);
    assert.ok(fs.existsSync(file),'the launcher deletes nothing');
    assert.throws(()=>real().noLiveHolder(lockFile(dir,'',0o644)),'an empty file must still be private');
  });

  it('refuses an empty lock that is filled during the wait',()=>{
    for(const written of [process.pid+'\n',deadPid()+'\n','12']){
      const file=lockFile(temp(),'');
      let waited=0;
      const run=load({atomics:{wait:(_a:unknown,_i:number,_v:number,ms:number)=>{waited=ms;fs.writeFileSync(file,written);}}});
      assert.equal(run.noLiveHolder(file),false,JSON.stringify(written));
      assert.ok(waited>=1000,'it waited before judging');
    }
  });

  it('refuses an empty lock that a living process still has open',()=>{
    const file=lockFile(temp(),'');
    const fd=fs.openSync(file,'r+');
    try{assert.equal(real().noLiveHolder(file),false);}
    finally{fs.closeSync(fd);}
    assert.equal(real().noLiveHolder(file),true,'left over once it is closed');
  });

  it('refuses an empty lock while something answers on the pilot port',async()=>{
    const server=net.createServer();
    await new Promise<void>(done=>server.listen(Number(idle),'127.0.0.1',done));
    try{assert.equal(real().noLiveHolder(lockFile(temp(),'')),false);}
    finally{await new Promise(done=>server.close(done));}
  });

  it('refuses an empty lock when either check cannot give an answer',()=>{
    const clear={status:1,stdout:'',stderr:''},refusedConnection={status:0};
    const judge=(lsof:object,probe:object)=>load({spawner:(file:string)=>file.endsWith('lsof')?lsof:probe})
      .noLiveHolder(lockFile(temp(),''));
    assert.equal(judge(clear,refusedConnection),true);
    assert.equal(judge({...clear,status:null},refusedConnection),false);
    assert.equal(judge({...clear,stderr:'lsof: error'},refusedConnection),false);
    assert.equal(judge(clear,{status:null}),false);
  });

  it('refuses a live holder, including one owned by another user',()=>{
    const dir=temp();
    assert.equal(real().noLiveHolder(lockFile(dir,process.pid+'\n')),false);
    assert.equal(real().noLiveHolder(lockFile(dir,'1\n')),false);
    for(const code of ['EPERM','EINVAL']){
      const probe=load({proc:{getuid:()=>process.getuid!(),kill:()=>{throw Object.assign(new Error(code),{code});}}});
      assert.equal(probe.noLiveHolder(lockFile(dir,deadPid()+'\n')),false,code);
    }
  });

  it('refuses a half-written lock: digits with no newline, even for a dead process',()=>{
    const dir=temp(),dead=String(deadPid());
    for(const content of [dead,dead.slice(0,-1),dead.slice(0,1)]){
      assert.equal(real().noLiveHolder(lockFile(dir,content)),false,JSON.stringify(content));
    }
  });

  // The server's own takeover would steal this one; the launcher is deliberately stricter.
  it('refuses a PID reused by an unrelated live program',async()=>{
    const other=spawn('/bin/sleep',['30']);
    try{
      assert.equal(real().noLiveHolder(lockFile(temp(),other.pid+'\n')),false);
    }finally{
      const gone=new Promise(done=>other.once('exit',done));
      other.kill();
      await gone;
    }
    assert.equal(real().noLiveHolder(lockFile(temp(),other.pid+'\n')),true,'free again once it exits');
  });

  it('refuses a malformed, oversized, unreadable or redirected lock',()=>{
    const dir=temp(),dead=deadPid();
    for(const content of ['\n',' ','0\n','-1\n','abc',dead+'abc',dead+' '+dead,' '+dead,dead+'\n\n','\0\0\0\0\0\0',dead+'\0','99999999999\n','4294967297\n']){
      assert.equal(real().noLiveHolder(lockFile(dir,content)),false,JSON.stringify(content));
    }
    const file=lockFile(dir,dead+'\n',0o644);
    assert.throws(()=>real().noLiveHolder(file));
    const target=path.join(temp(),'target');
    fs.writeFileSync(target,dead+'\n',{mode:0o600});
    fs.rmSync(file);
    fs.symlinkSync(target,file);
    assert.throws(()=>real().noLiveHolder(file));
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.throws(()=>real().noLiveHolder(file));
  });

  it('lets pilot() continue past a dead lock and stop at a live one or blocked.json',()=>{
    const folder=temp(),board=path.join(folder,'board');
    for(const name of ['','home','tmp','cache','state','gateway','network','disabled-host']){
      fs.mkdirSync(path.join(board,name),{mode:0o700});
    }
    const write=(file:string,value:unknown)=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});
    const installationId='11111111-2222-3333-4444-555555555555';
    write(path.join(folder,'install-plan.json'),{schema:'ats.owner-plan.v1',enabled:false,port:Number(idle),ccSource:'/x/cc',
      sourceEnvFile:'/elsewhere/env',node:process.execPath,requestedHost:'pilot.example.test',zone:'example.test',
      tenantId:'tenant-1234',installationId});
    write(path.join(folder,'identity.json'),{pilotOnly:true,companyName:'Co',locationName:'Co',ownerSubject:'owner@example.test',
      companyId:'c',locationId:'l',workspaceId:'w',ownerChatId:'1',pilotContactIds:['contact1']});
    write(path.join(board,'mission-control.db'),'');
    write(path.join(board,'prepared.json'),{schema:'ats.owner-prepared.v2',enabled:false,installationId,
      registrationPending:true,database:path.join(board,'mission-control.db'),lineProofPending:false});
    const reaches=()=>{const run=real();assert.throws(()=>run.pilot(board));return run.phase();};

    lockFile(board,deadPid()+'\n');
    assert.equal(reaches(),'line and contact evidence');
    lockFile(board,'');
    assert.equal(reaches(),'line and contact evidence');
    lockFile(board,process.pid+'\n');
    assert.equal(reaches(),'private installation');
    lockFile(board,deadPid()+'\n');
    write(path.join(board,'blocked.json'),{});
    assert.equal(reaches(),'private installation');
  });

  it('still reads the database a killed server left mid-write',()=>{
    const dir=temp(),database=path.join(dir,'mission-control.db');
    const crash=spawnSync(process.execPath,['-e',`
      const db=new (require(${JSON.stringify(require.resolve('better-sqlite3'))}))(${JSON.stringify(database)});
      db.pragma('journal_mode = WAL');
      db.exec("CREATE TABLE workspaces(id,company_id,archived_at);CREATE TABLE companies(id);CREATE TABLE company_ghl_bindings(company_id,ghl_location_id);INSERT INTO companies VALUES('c');INSERT INTO workspaces VALUES('w','c',NULL);INSERT INTO company_ghl_bindings VALUES('c','l')");
      process.kill(process.pid,'SIGKILL');`]);
    assert.equal(crash.signal,'SIGKILL');
    assert.ok(fs.existsSync(database+'-wal'));
    real().verifyBinding({settings:{DATABASE_PATH:database},who:{workspaceId:'w',companyId:'c',locationId:'l'}});
    assert.equal(new Database(database,{readonly:true}).prepare('SELECT COUNT(*) n FROM workspaces').pluck().get(),1);
  });

  // Each contender does what a start does, in order: the launcher's lock check, then
  // Next's port bind, then the product's own takeover. The winner stays running.
  // Both check the lock at the same moment, then listen in turn: Linux can refuse both of two
  // listen() calls made at the same instant (read in the kernel source, not reproduced).
  it('leaves exactly one running when two starts arrive at once over a dead or empty lock',async()=>{
    const contender=path.join(temp(),'contender.ts');
    fs.writeFileSync(contender,`
      import fs from 'node:fs';
      import path from 'node:path';
      import net from 'node:net';
      import {createHash} from 'node:crypto';
      import {spawnSync} from 'node:child_process';
      import {claimStartupLock} from ${JSON.stringify(path.resolve(__dirname,'../../src/lib/startup-lock'))};
      ${between('const hash =','function pilot(board)').replace(PILOT_PORT,'const port = process.argv[4];')}
      const [dir,at]=[process.argv[2],Number(process.argv[3])];
      process.umask(0o077); // as main() does, so the winner's new lock is private like the real one
      while(Date.now()<at){}
      const lock=path.join(dir,'mission-control.lock');
      let free=false;
      try{free=noLiveHolder(lock);}
      catch(error:any){
        // The winner removed the stale lock while it was being read: a start refused by this check.
        if(error.code!=='ENOENT'||error.path!==lock)throw error;
      }
      if(!free)process.exit(4);
      const server=net.createServer(socket=>socket.destroy());
      server.on('error',(error:any)=>{
        if(error.code!=='EADDRINUSE')throw error;
        fs.writeSync(2,'listen '+error.code+' on port '+port);
        process.exit(3);
      });
      process.stdout.write('CHECKED ');
      process.stdin.once('data',()=>server.listen(Number(port),'127.0.0.1',()=>{
        if(!claimStartupLock(dir))process.exit(5);
        process.stdout.write('WON '+process.pid);
        setTimeout(()=>process.exit(0),120000);
      }));
    `);
    const env:NodeJS.ProcessEnv={...process.env,NODE_ENV:'production'};
    delete env.NODE_TEST_CONTEXT;
    for(const content of [deadPid()+'\n','',deadPid()+'\n']){
      const dir=temp();
      lockFile(dir,content);
      // A port of its own for each round, taken just before it starts.
      const port=await freePort();
      const at=String(Date.now()+1500);
      const children=[0,1].map(()=>spawn(process.execPath,['--import','tsx',contender,dir,at,port],{env}));
      const closed=children.map(child=>new Promise(done=>child.once('close',done)));
      try{
        const starts=children.map(child=>{
          let out='',err='',checked=()=>{};
          const ready=new Promise<void>(done=>{checked=done;});
          // Settles when a contender has either won (and stays up) or exited.
          const settled=new Promise<{code:number|null;out:string;err:string}>(done=>{
            child.stderr.on('data',chunk=>{err+=chunk;});
            child.stdout.on('data',chunk=>{out+=chunk;if(out.includes('CHECKED'))checked();if(out.includes('WON '+child.pid))done({code:null,out,err});});
            child.on('close',code=>{checked();done({code,out,err});});
          });
          return {child,ready,settled};
        });
        // Both lock checks are over before either listens; the second listens once the first has won or exited.
        await Promise.all(starts.map(start=>start.ready));
        for(const {child,settled} of starts){
          if(child.exitCode===null)child.stdin.end('go');
          await settled;
        }
        const results=await Promise.all(starts.map(start=>start.settled));
        const winners=results.filter(r=>r.code===null);
        assert.equal(winners.length,1,JSON.stringify(results));
        // 3 lost the port; 4 arrived late enough for the launcher's own check to refuse it.
        assert.ok(results.some(r=>r.code===3||r.code===4),JSON.stringify(results));
        assert.match(winners[0].out,/lock acquired \(pid \d+/,'the product lock was really claimed, not skipped');
        assert.equal(children.filter(child=>child.exitCode===null&&child.signalCode===null).length,1);
      }finally{
        for(const child of children)child.kill();
        await Promise.all(closed);
      }
    }
  });

  // The guarantee above rests on this order inside the installed Next.
  it('relies on Next binding the port before it loads instrumentation',()=>{
    const next=fs.readFileSync(require.resolve('next/dist/server/lib/start-server.js'),'utf8');
    const listening=next.indexOf("server.on('listening'");
    assert.ok(listening>0&&next.indexOf('await getRequestHandlers(')>listening);
    assert.ok(next.indexOf("server.on('error'")<next.indexOf('server.listen(port, hostname)'));
  });
});
