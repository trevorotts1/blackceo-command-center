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
// "no thanks" moved from ordinary to unsure: a bare decline ends contact, so a person decides.
test('the shared four-answer examples are unchanged and the rule gives each answer',()=>{
 const bytes=readFileSync(join(__dirname,'../fixtures/ad-to-text-verdict-examples.json'));
 assert.equal(createHash('sha256').update(bytes).digest('hex'),'eed328af5ec0a18e2fda004f46c728ab70b902fddc2340845dacee9246855118');
 const answers:Record<string,string[]>=JSON.parse(bytes.toString());
 assert.ok(Object.values(answers).flat().length>=150);
 // The screen's own answers are unchanged. These ordinary ones have a word that is not harmless.
 const held=new Set(['no','my email is a@b.com','can you send me the info?',"no I can't make it","I don't know",
  'call me tomorrow','text me the link','\u{1f44d}','quien es',"I didn't get the link",'I did not receive the video',
  'I had enough time to review it, looks good','We are done painting, when can you inspect?','No recib\u00ed el enlace']);
 for(const [answer,bodies] of Object.entries(answers)){
  assert.deepEqual(bodies.filter(body=>verdict(body,false)!==answer),[],answer);
  assert.deepEqual(bodies.filter(body=>verdict(body)!==(held.has(body)?'unsure':answer)),[],answer);
 }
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

test('a clear request wins wherever it sits',()=>{
 for(const words of ["no thank you", "No gracias", "get a life", "I want out", "get me out of this", "take this number out of your program", "do not include me in any of this", "this number belongs to someone else now", "I am not the person you are looking for", "give it a rest", "we are done here", "wipe my info", "stay away from me", "enough is enough", "I want it to end", "this has to end", "bug off", "turn off the notifications", "st0p", "nunca m\u00e1s", "I am not really that interested", "s t o p", "no estoy para nada interesado", "I really do not want any of this"])
  for(const body of [words,`hi there hope you had a lovely weekend ${words}`,
    `ok so I thought about it all morning and honestly ${words} thank you and have a nice day`])
   assert.notEqual(verdict(body),'ordinary',body);
 for(const body of ["I want outdoor lighting on the patio", "I want to end my lease before summer", "Do you have wipes for the kids", "My friend went with me last time", "I'm not buying a new one, just need it repaired", "Can we have the conversation over the phone?", "I don't need any help with parking, just the address please", "Why are you closed on Mondays?", "No, include me too please", "I do not want to be late, what time should I arrive?", "What time does the last class of the day end?"])assert.equal(verdict(body,false),'ordinary',body);
});

test('each line and sentence is judged on its own too',()=>{
 for(const words of ['stop texting me','STOP','please remove me','take my number off','can I stop by?',"I'm done."]){
  const end=/[.?]$/.test(words)?words:`${words}.`;
  for(const body of [`Hello there. ${end}`,`${end} Thank you so much for all of your help today.`,
    `I saw the 50% off deal. ${end}`,`${end} What time do you open on Saturday?`,`Hello there\n${words}\nthank you`,
    `Is it $20.00? ${end} See www.example.com/a.html`])assert.notEqual(verdict(body),'ordinary',body);
 }
 // One sentence records a stop only where main records the whole text.
 assert.equal(verdict('STOP. Thanks a lot for everything you did'),'stop');
 assert.equal(verdict('Thanks a lot. STOP'),'asked');
 for(const body of ['Hi there. How much is it? Thank you.','Is Dr. Lee in? I want to book at 5 p.m. on Friday.',
   'It is $20.00 a session.\nSee you at 12 St. Paul St. tomorrow! Great.',
   'I filled out www.example.com/offer.html; can you check it?'])assert.equal(verdict(body,false),'ordinary',body);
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

test('a word off the harmless list is never answered',async()=>{
 const {default:list}=await import('../../src/lib/ad-to-text/harmless-words.mjs');
 // The same bytes as onboarding's crm/harmless-words.txt, which pins this hash too.
 assert.equal(createHash('sha256').update(list).digest('hex'),'a04120579ba42a606d9517c7bbd09b36e44eda07e9e380ca6c36b3253ee61f24');
 for(const body of ['please stop texting me','leave me alone','wrong number','take me off this list','opt me out']){
  assert.notEqual(verdict(body),'ordinary',body);
  assert.notEqual(heldKind(`${body}\nHere's my priority code: BR7K-A-TEST234567`,'BR7K'),'ordinary',body);
 }
 for(const body of ['zzqx','how much is it zzqx','how much is it not','\u{1f44d}',''])assert.equal(verdict(body),'unsure',body);
 assert.equal(verdict('how much is it?'),'ordinary');
 assert.equal(heldKind('zzqx','BR7K'),'unsure');
});

// Stops the screen alone misses; only the word rule holds them.
const WORD_RULE_STOPS=['buzz somebody else','go bug somebody else','yall need to chill','my inbox is closed to you'];
const adLine="Here's my priority code: BR7K-A-TEST234567";

test("the code does not lift the word rule from the customer's words",()=>{
 for(const body of WORD_RULE_STOPS){
  assert.equal(verdict(body,false),'ordinary',body);
  assert.equal(heldKind(`${body}\n${adLine}`,'BR7K'),'unsure',body);
 }
});

test('a made-up code lifts nothing from an unknown word',()=>{
 for(const suffix of ['ZZZZZZZZZZ','2222222222'])assert.equal(heldKind(`zzqx BR7K-B-${suffix}`,'BR7K'),'unsure');
});

test('only the exact approved ad text is answered with an unknown word',()=>{
 const ad='Hi! I saw your ad about zzqx roofing. How can I find out if I qualify?';
 assert.equal(heldKind(`${ad}\n${adLine}`,'BR7K',ad),'ordinary');
 assert.equal(heldKind(`  ${ad.toUpperCase()} \n\n${adLine}`,'BR7K',ad),'ordinary');
 for(const body of [`${ad} zzqz\n${adLine}`,`${ad}\nbuzz somebody else\n${adLine}`,`${ad.replace('zzqx','zzqy')}\n${adLine}`])
  assert.equal(heldKind(body,'BR7K',ad),'unsure',body);
 assert.equal(heldKind(`stop texting me\n${adLine}`,'BR7K','stop texting me'),'stop');
 const campaign={companyId:'c',locationId:'l',campaignId:'k',revision:1,prefix:'BR7K',number:'+12025550123',answers:{draft:ad}};
 const state={authenticated:true,suppressed:false,replyPermitted:true,optOut:false,duplicate:false,campaignActive:true};
 assert.notEqual(evaluateInbound({companyId:'c',locationId:'l',to:campaign.number,channel:'SMS',direction:'inbound',
  messageId:'m',contactId:'p',conversationId:'t',body:`${ad}\n${adLine}`},campaign,state).reason,'suppressed-or-permission-unknown');
});

test("the campaign's own words and goal wording count for that campaign only",()=>{
 const ad='Hi! I saw your ad about zzqx roofing. How can I find out if I qualify?';
 for(const body of ['how much is zzqx roofing','can i find out how much',ad,`can i find out how much\n${adLine}`]){
  assert.equal(heldKind(body,'BR7K',ad),'ordinary',body);
  assert.equal(heldKind(body,'BR7K'),'unsure',body);
  assert.equal(heldKind(body,'BR7K','Hi! Can you tell me more?'),'unsure',body);
 }
 const words=('no not never out off stop quit leave goodbye bye done gone finished forget lose cancel remove text message '
  +'call number phone list reply contact wrong who dont won\'t \u{1f44b}').split(' ');
 for(const word of words) assert.equal(heldKind(word,'BR7K',`zzqx ${words.join(' ')}`),heldKind(word,'BR7K'),word);
});

test("the ad's own text is answered when the offer trips the screen",()=>{
 for(const offer of ['junk removal','a free legal consultation','our spam call blocker']){
  const ad=`Hi! I saw your ad about ${offer}. How can I buy it?`;
  assert.equal(verdict(ad),'unsure',ad);
  assert.equal(heldKind(`${ad}\n${adLine}`,'BR7K',ad),'ordinary',ad);
  assert.equal(heldKind(`${ad} zzqz\n${adLine}`,'BR7K',ad),'unsure',ad);
 }
});

test('an offer name opens no dismissal made from its words',()=>{
 const cases:[string,string,string[]][]=[
  ['Skip Bin Hire','bin hire',['skip me','please skip us','you can skip my house']],
  ['Drop Off Laundry','',['drop us','drop it']],['Exit Planning','',['exit']],
  ['Trash and Waste Hauling','',['this is trash','what a waste of my time']],
  ['Pest Control','',['you are a pest']],
  ['Zzqx Vorpal Coaching','zzqx vorpal',['zzqx me','you vorpal','this is zzqx','go vorpal it']],
 ];
 for(const [offer,phrase,stops] of cases){
  const ad=`Hi! I saw your ad about ${offer}. How can I book a time?`;
  for(const body of stops) for(const text of [body,`${body}\n${adLine}`]) assert.notEqual(heldKind(text,'BR7K',ad),'ordinary',`${offer}: ${text}`);
  if(phrase) assert.equal(heldKind(`how much is ${phrase}`,'BR7K',ad),'ordinary',phrase);
 }
 for(const word of 'skip drop exit pause trash waste pest'.split(' ')) assert.equal(heldKind(`zzqx ${word}`,'BR7K',`zzqx ${word}`),'unsure',word);
 for(const body of ['please let me be','just let us be','please do me a favor and let this be','please give up on me','move on']) assert.notEqual(verdict(body),'ordinary',body);
});
