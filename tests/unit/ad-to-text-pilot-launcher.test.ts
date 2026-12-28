import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// main() alone, with every check it calls stubbed: what each start mode hands to execve.
const source=fs.readFileSync(path.resolve(__dirname,'../../scripts/ad-to-text-pilot.cjs'),'utf8');
const main=source.slice(source.indexOf('function main()'),source.indexOf('try { main(); }'));

function start(mode:string,fail?:'pilot'|'signedHeld'){
  const calls:string[]=[];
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
    signedHeld:step('signedHeld',{AD_TO_TEXT_ENABLED:'1',AD_TO_TEXT_STOP_BUILDS:'1'}),
  });
  let refused=false;
  try{vm.runInContext(main+'\nmain();',context);}catch{refused=true;}
  return {env,calls,refused};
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
