// Deferred acceptance suite. Run only after the complete product has been built.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {visitCode, createDraft, parseCode, evaluateInbound} from './sms.mjs';

const code = 'BR7K-A-6QX9T4K2MP';
const body = 'Hi! Me + you & 50% back?\nRésumé 🎤';
const number = '+12025550123';
const rng = () => {
  let n = 0;
  return {getRandomValues(bytes){return bytes.fill(n++);}};
};

test('iOS and standard links encode the draft once', () => {
  for (const apple of [true, false]) {
    const draft = createDraft(number, body, code, apple);
    assert.ok(draft.href.startsWith('sms:' + number + (apple ? '&' : '?') + 'body='));
    assert.equal(decodeURIComponent(draft.href.split('body=')[1]), body + "\nHere's my priority code: " + code);
    assert.equal(parseCode(draft.body,'BR7K'),code);
  }
});

test('a session survives reload and separates campaigns and variants', () => {
  const map = new Map();
  const storage = {getItem: key=>map.get(key), setItem: (key,value)=>map.set(key,value)};
  const random = rng();
  const make = (p,v) => visitCode(p,v,storage,random,new Map());
  const a = make('BR7K','A');
  assert.equal(a,'BR7K-A-AAAAAAAAAA');
  assert.equal(a,make('BR7K','A'));
  assert.equal(make('BR7K','B'),'BR7K-B-BBBBBBBBBB');
  assert.equal(make('PL9T','A'),'PL9T-A-CCCCCCCCCC');
  for (const value of ['Z', 'a', '', null, 'A&B', ['A'], 'U']) {
    assert.equal(make('BR7K',value),'BR7K-U-DDDDDDDDDD');
  }
  assert.throws(()=>make('bad','A'));
});

test('rehydration keeps a page code when storage is missing, blocked or read-only', () => {
  const fail = ()=>{throw Error('storage blocked');};
  for (const storage of [null, {getItem:fail,setItem:fail}, {getItem:()=>null,setItem:fail}]) {
    const page = new Map(), random = rng();
    const make = m => visitCode('BR7K','A',storage,random,m);
    const first = make(page);
    assert.equal(make(page),first);
    assert.notEqual(make(new Map()),first);
  }
});

test('reject malformed drafts, destination overrides and preexisting references', () => {
  assert.throws(()=>createDraft('sms:123',body,code,true));
  assert.throws(()=>createDraft(number+'?body=oops',body,code,true));
  for (const message of [body+' '+code,body+' PL9T-C-BAD','Priority code: something','',null]) {
    assert.throws(()=>createDraft(number,message,code,true));
  }
  for (const value of ['unexpected',code+'Z',code+'-extra',code+'\nother']) {
    assert.throws(()=>createDraft(number,body,value,true));
  }
});

test('a single exact code is required even alongside incomplete references', () => {
  assert.equal(parseCode(code.toLowerCase(),'BR7K'),code);
  assert.equal(parseCode('Please help! ('+code+').','BR7K'),code);
  for (const input of ['no code',code+' extra '+code,code+'Z',code+'-extra',
      code.replace('BR7K','P123'),code+' PL9T-C-BAD',code+' BR7K-',code+' BR7K-A-',
      'Priority code: BAD\n'+code,code+' Priority code: ',code+' PL9T-X-6QX9T4K2MP',null]) {
    assert.equal(parseCode(input,'BR7K'),null);
  }
});

const campaign = {companyId:'demo',locationId:'here',campaignId:'review',revision:1,
  prefix:'BR7K',number,requireRegisteredVisit:true,answers:{draft:body}};
const inbound = {companyId:'demo',locationId:'here',conversationId:'thread',contactId:'contact',
  messageId:'received-1',to:number,direction:'inbound',channel:'SMS',body:body+' '+code};
const ready = {authenticated:true,campaignActive:true,replyPermitted:true,suppressed:false,
  optOut:false,duplicate:false,owner:'none',entryAllowed:true,visitStatus:'matched'};
const decide = (event={},state={},plan={}) =>
  evaluateInbound({...inbound,...event},{...campaign,...plan},{...ready,...state});

test('eligibility still needs a transactional claim and never sends a message', () => {
  assert.deepEqual(decide(),{decision:'eligible',reason:'claim-required',code,variant:'A',attribution:'registered'});
  assert.equal(decide({body:code.replace('-A-','-U-')}).variant,'U');
  assert.equal(decide({body:'My name is Maya'}).decision,'ignore');
  assert.equal(decide({body:code+' BR7K-B-ZZZZZZZZZZ'}).decision,'review');
  // Words beside the code are the customer's own, so a broken second code is held for a person.
  assert.equal(decide({body:code+' BR7K-B-BAD'}).reason,'suppressed-or-permission-unknown');
});

test('the earlier "50% off" ad text is now held for a person', () => {
  const held = decide({body:'Hi! Me + you & 50% off?\nRésumé 🎤 '+code});
  assert.deepEqual([held.decision,held.reason],['ignore','suppressed-or-permission-unknown']);
});

test('a syntactically valid invented code cannot earn verified attribution', () => {
  const event = {body:'BR7K-B-ZZZZZZZZZZ'};
  const absent = {visitStatus:'absent'};
  assert.equal(decide(event,absent).decision,'review');
  assert.equal(decide(event,absent,{requireRegisteredVisit:undefined}).decision,'review');
  const permissive = {requireRegisteredVisit:false};
  const unverified = decide(event,absent,permissive);
  assert.equal(unverified.decision,'eligible');
  assert.equal(unverified.attribution,'unverified');
  for (const visitStatus of ['conflict','expired','unknown',undefined]) {
    assert.equal(decide(event,{visitStatus},permissive).decision,'review');
  }
});

test('tenant, channel, receiving number, event identity and opt-outs take priority', () => {
  for (const event of [{companyId:'other'},{locationId:'other'},{channel:'Chat'},
      {direction:'outbound'},{to:'+12025550199'},{messageId:''},{contactId:''},
      {conversationId:''},{body:' STOP '+code},{body:'Unsubscribe\n'+code}]) {
    assert.equal(decide(event).decision,'ignore');
  }
  for (const state of [{authenticated:false},{campaignActive:false},{replyPermitted:false},
      {suppressed:true},{suppressed:undefined},{optOut:true},{optOut:undefined},{duplicate:true}]) {
    assert.equal(decide({},state).decision,'ignore');
  }
  assert.equal(evaluateInbound(inbound,campaign,{}).decision,'ignore');
});

test('an owned or repeat thread is never automatically reassigned', () => {
  for (const state of [{owner:'human'},{owner:'native_ghl'},{owner:'openclaw_inbound'},
      {owner:undefined},{entryAllowed:false},{entryAllowed:undefined}]) {
    assert.equal(decide({},state).decision,'record-only');
  }
});
