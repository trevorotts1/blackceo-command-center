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
 assert.equal(createHash('sha256').update(bytes).digest('hex'),'f5ce8644f690c3b451d6e469a7df0fea46ff3edc360bcf794dd70c53f9d0b9ff');
 const answers:Record<string,string[]>=JSON.parse(bytes.toString());
 assert.ok(Object.values(answers).flat().length>=150);
 for(const [answer,bodies] of Object.entries(answers))assert.deepEqual(bodies.filter(body=>verdict(body)!==answer),[],answer);
 assert.equal(verdict(undefined),'ordinary');
});

test("the ad's own code excuses nothing the customer wrote",()=>{
 const code='BR7K-A-TEST234567';
 for(const [expected,words] of [['stop','stop texting me'],['asked','please remove me'],['unsure','can I stop by?'],
   ['ordinary','how much is it?']] as [string,string][]){
  const [first,...others]=words.split(' '),rest=others.join(' ');
  for(const body of [`${code} ${words}`,`${words} ${code}`,`${first} ${code} ${rest}`,`${words} (${code})`,
    `[${code}] ${words}`,`${words} #${code}`,`${words} - ${code}`,`${words}-${code}`,`${words}\n${code}`,
    `${code.toLowerCase()} ${words}`,`${code}: ${words} ${code}`])assert.equal(heldKind(body,'BR7K'),expected,body);
 }
 for(const body of [code,` (${code}). `,`#${code}`,`Hi, I saw the ad.\nHere's my priority code: ${code}`])
  assert.equal(heldKind(body,'BR7K'),'ordinary',body);
 // A look-alike is text like any other, and so is an emoji beside the code.
 for(const body of ['BR7K-AB stop by?','ZZZZ-A-TEST234567 stop by?',`\u{1f6d1} ${code}`])
  assert.notEqual(heldKind(body,'BR7K'),'ordinary',body);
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

test("the ad's label line changes no answer",()=>{
 const code='BR7K-A-TEST234567';
 const labels=["Here's my priority code: ",'HERE\u2019S MY PRIORITY CODE ','heres my priority code:',
  'Here\u2018s my priority code - ',"here's my\npriority code : "];
 for(const [expected,words] of [['stop','stop texting me'],['stop','STOP'],['asked','please remove me'],
   ['unsure','can I stop by?'],['unsure','done'],['ordinary','how much is it?'],['ordinary','see you Tuesday']])
  for(const label of labels){
   const line=label+code;
   for(const body of [`${words}\n${line}`,`${line}\n${words}`,`${words} ${line}`,`${line} ${words}`,
     `${words} (${line})`,`${line}. ${words}`])assert.equal(heldKind(body,'BR7K'),expected,body);
  }
});

test('a discount is a price, not a stop signal',()=>{
 for(const body of ['50% off?','Is it 50 % off today?','I saw 50 percent off','Do I still get $20 off?',
   '20 dollars off, right?','Hi! Me + you & 50% off?'])assert.equal(verdict(body),'ordinary',body);
 // Before a discount the words read as they do alone; after one, as after any other sentence.
 for(const words of ['stop texting me','STOP','please remove me','take my number off','these texts are harassment'])
  for(const [body,same] of [[`${words}. $20 off`,words],[`${words}, 20 dollars off`,words],[`50% off. ${words}`,`Hello. ${words}`]]){
   assert.equal(verdict(body),verdict(same),body);
   assert.notEqual(verdict(body),'ordinary',body);
  }
 // A bare number is no discount.
 assert.equal(verdict('take 2 off'),'unsure');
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
 assert.equal(gate('BR7K-A-TEST234567 can I stop by?'),'suppressed-or-permission-unknown');
 assert.notEqual(gate('BR7K-A-TEST234567 how much is it?'),'suppressed-or-permission-unknown');
 // Main records a text that opens with "end"; this rule no longer does, so it holds it for a person.
 assert.equal(gate('End of the month works for me'),'suppressed-or-permission-unknown');
 assert.notEqual(gate('Tuesday at 3 works for me'),'suppressed-or-permission-unknown');
});
