import './_isolated-db';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {optedOut} from '../../src/lib/ad-to-text/optout.mjs';
import {evaluateInbound} from '../../src/lib/ad-to-text/sms.mjs';

// The same bytes and pin live in trevorotts1/openclaw-onboarding
// (87-ad-to-text-system/crm/tests/optout-examples.json). Change both repos together.
const PIN='8fb119809d8777388494382f0812d1af7d028690345d133f064f4f43040e2b6f';
const raw=readFileSync(join(__dirname,'../fixtures/ad-to-text-optout-examples.json'));
const rows:{optOut:string[];notOptOut:string[]}=JSON.parse(raw.toString());

test('the shared opt-out examples are unchanged and both lists agree with the rule',()=>{
 assert.equal(createHash('sha256').update(raw).digest('hex'),PIN);
 assert.ok(rows.optOut.length&&rows.notOptOut.length);
 assert.deepEqual(rows.optOut.filter(body=>!optedOut(body)),[]);
 assert.deepEqual(rows.notOptOut.filter(body=>optedOut(body)),[]);
 assert.equal(optedOut(undefined),false);
});

test('opt-out patterns stay fast on long input',()=>{
 for(const body of ['stop '.repeat(3200),'stop'+' '.repeat(15000)+'x','take me off your '.repeat(900),
   'please '.repeat(2200),"don't ".repeat(2600),'you stop texting '.repeat(900),'no me escriban '.repeat(1000),
   'stop, '.repeat(2600),"don't please ".repeat(1200)]){
  const started=performance.now();
  optedOut(body);
  assert.ok(performance.now()-started<1000,body.slice(0,20));
 }
});

test('the inbound gate uses the shared rule',()=>{
 const campaign={companyId:'c',locationId:'l',campaignId:'k',revision:1,prefix:'BR7K',number:'+12025550123'};
 const event={companyId:'c',locationId:'l',to:campaign.number,channel:'SMS',direction:'inbound',
  messageId:'m',contactId:'p',conversationId:'t'};
 const state={authenticated:true,suppressed:false,replyPermitted:true,optOut:false,duplicate:false,campaignActive:true};
 const gate=(body:string)=>evaluateInbound({...event,body},campaign,state).reason;
 assert.equal(gate('please leave me alone'),'suppressed-or-permission-unknown');
 assert.notEqual(gate('End of the month works for me'),'suppressed-or-permission-unknown');
});
