import './_isolated-db';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {heldKind,optedOut,verdict} from '../../src/lib/ad-to-text/optout.mjs';
import {evaluateInbound} from '../../src/lib/ad-to-text/sms.mjs';

// The same bytes and pin live in trevorotts1/openclaw-onboarding
// (87-ad-to-text-system/crm/tests/optout-examples.json). Change both repos together.
const PIN='c1164e05d0c2bb71226ff2a426a28a492b1e185e50af7fa1362e4971a1a297d4';
const raw=readFileSync(join(__dirname,'../fixtures/ad-to-text-optout-examples.json'));
const rows:{optOut:string[];notOptOut:string[]}=JSON.parse(raw.toString());

test('the shared opt-out examples are unchanged and both lists agree with the rule',()=>{
 assert.equal(createHash('sha256').update(raw).digest('hex'),PIN);
 assert.ok(rows.optOut.length&&rows.notOptOut.length);
 assert.deepEqual(rows.optOut.filter(body=>!optedOut(body)),[]);
 assert.deepEqual(rows.notOptOut.filter(body=>optedOut(body)),[]);
 assert.equal(optedOut(undefined),false);
});

// The same bytes and pin live in trevorotts1/openclaw-onboarding
// (87-ad-to-text-system/crm/tests/verdict-examples.json). Change both repos together.
test('the shared four-answer examples are unchanged and the rule gives each answer',()=>{
 const bytes=readFileSync(join(__dirname,'../fixtures/ad-to-text-verdict-examples.json'));
 assert.equal(createHash('sha256').update(bytes).digest('hex'),'bd6d64ea3b97eee86ba9e2419e86da1e0b5a1bbad68a496196d993a65b055fdb');
 const answers:Record<string,string[]>=JSON.parse(bytes.toString());
 assert.ok(Object.values(answers).flat().length>=150);
 for(const [answer,bodies] of Object.entries(answers))assert.deepEqual(bodies.filter(body=>verdict(body)!==answer),[],answer);
 assert.equal(verdict(undefined),'ordinary');
});

test("the ad's own code never hides what the customer added",()=>{
 const code='BR7K-A-TEST234567', opening="Hi, I saw the ad.\nHere's my priority code: ";
 const added:[string,string][]=[['asked','please remove me'],['asked','do not text me'],['asked','no me manden mensajes'],
  ['asked','borrenme de la lista'],['stop','stop texting me'],['stop','STOP'],['stop','basta']];
 for(const [expected,text] of added)
  for(const body of [`${code} ${text}`,`${code}. ${text}`,`${code}\n${text}`,`${code}, ${text}!`,`${text} ${code}`,
    `${text}. ${code}`,`${opening}${code} ${text}`,`(${code}) ${text}`,`${code.toLowerCase()} - ${text}`])
   assert.equal(heldKind(body,'BR7K'),expected,body);
 for(const body of [code,` ${code}. `,opening+code,`${code} how much is it?`,`${code} cuanto cuesta`,
   `${code} can I stop by?`,`Can I stop by? ${code}`])assert.equal(heldKind(body,'BR7K'),'ordinary',body);
 // Only the exact code of this route excuses anything.
 for(const body of ['BR7K-AB can I stop by?','BR7K- can I stop by?','ZZZZ-A-TEST234567 can I stop by?'])
  assert.equal(heldKind(body,'BR7K'),'unsure',body);
 assert.equal(heldKind(`${code} can I stop by?`,''),'unsure');
});

test('the four answers stay fast on long input',()=>{
 for(const body of ['no '.repeat(3200),'not text '.repeat(1700),'a'.repeat(16000),'stop '.repeat(3200)]){
  const started=performance.now();
  verdict(body);
  assert.ok(performance.now()-started<2000,body.slice(0,20));
 }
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
 assert.equal(gate('can I stop by?'),'suppressed-or-permission-unknown');
 assert.equal(gate('BR7K-A-TEST234567 please remove me'),'suppressed-or-permission-unknown');
 assert.notEqual(gate('BR7K-A-TEST234567 can I stop by?'),'suppressed-or-permission-unknown');
 // Main records a text that opens with "end"; this rule no longer does, so it holds it for a person.
 assert.equal(gate('End of the month works for me'),'suppressed-or-permission-unknown');
 assert.notEqual(gate('Tuesday at 3 works for me'),'suppressed-or-permission-unknown');
});
