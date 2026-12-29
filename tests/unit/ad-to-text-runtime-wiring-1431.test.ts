import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac, randomBytes, generateKeyPairSync, sign as cryptoSign} from 'node:crypto';
import {writeFileSync, rmSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {create, setup, digest, profile, type Profile, Issue} from '../../src/lib/ad-to-text/store';
import {lease, submit, progress} from '../../src/lib/ad-to-text/jobs';
import {deployment} from '../../src/lib/ad-to-text/deployment';
import {reportRoutes, requireRoute} from '../../src/lib/ad-to-text/receiver';
import {recordHandoff,reminders} from '../../src/lib/ad-to-text/handoff';
import {schema} from '../../src/lib/db/schema';
import {migrations,runMigrations} from '../../src/lib/db/migrations';
import {register,incoming,outcome,readOutcomeMapping} from '../../src/lib/ad-to-text/events';
import {smsMessageTypeId} from '../../src/lib/ad-to-text/sms-trigger';
import {acceptSignedInbound, classifySignedInboundBody, mergeInboundAuthority, resolveSignedInboundRoute, signedInboundServerTimePayload, SIGNED_INBOUND_ENVELOPE_SCHEMA} from '../../src/lib/ad-to-text/signed-inbound';
import {validateExternalWorkflow,validateWorkflowRuntimeDraft} from '../../src/lib/ad-to-text/workflow-approval';
import {scope, authenticate, consume} from '../../src/lib/ad-to-text/service-auth';
import {HANDOFF_REQUEST, consumeHandoff} from '../../src/lib/ad-to-text/responder-handoff';
import {actions} from '../../src/lib/ad-to-text/service-actions';

// Same in-memory profile/campaign fixture shape as tests/unit/ad-to-text-control.test.ts.
const p: Profile = {conversationResponder:'native_ghl',enabled:true, permissionRevision:'first', pilotOnly:false, tenantId:'sample-tenant',
  commandOrigin:'https://private.example', companyId:'example', ownerSubject:'owner', ownerChatId:'private',
  workspaceId:'sales', locationId:'demo', installationId:'local', domain:'page.example',
  lines:['+12025550123'], calendars:[], companyName:'Example', locationName:'Demo', guideBase:'',
  publicBase:'https://visits.example/api/ad-to-text'};
const approvals = {plan:true, nativeTranslation:true, crmWrites:true, publish:true, paidGeneration:false};

function fixture(qualify=false, draft='Can I learn more?') {
  const db = setup(new Database(':memory:'));
  const c = create(db, p, {offer:'Consultation', audience:'Local owners', goal:'guide', price:'100',
    facts:'One session', nextStep:'Read the details', destination:'https://offer.example/', owner:'Sales',
    backupOwner:'Support', draft, voice:'Warm', reply:'How can I help?',
    objection:'Listen', style:'2', founder:'Sample', timeZone:'UTC',
    ...(qualify?{goal:'qualify',question:'Your goal?',qualifyingAnswer:'Ready',
      crmField:'fit',qualifyPositiveValues:'Ready',stage:'Qualified'}:{})});
  return {db, c, request:{revision:c.revision, approvals, capCents:0}};
}

function publish(db: ReturnType<typeof setup>, target=p, stopAt?:'expired'|'deployment-prepare'|'deployment-open'|'replay'|'publish') {
  const {job, fence} = lease(db, target,{namePolicyVersion:'2'});
  const refs = {runId:job.runId, fence};
  db.prepare('DELETE FROM ats_routes').run();
  assert.throws(() => requireRoute(db, target, job));
  reportRoutes(db, target, {pilot:target.pilotOnly, contactDigest:digest(JSON.stringify([...(target.pilotContactIds || [])].sort())),
    observed:Date.now(), routes:[{campaignId:job.campaignId, prefix:job.prefix, number:job.number,
      revision:job.revision, expires:Date.now() + 90000}]});
  assert.throws(() => requireRoute(db, target, {...job, revision:job.revision + 1}));
  const bindings = {funnelId:'funnel', funnelFolderId:'folder', stepId:'step', pageId:'page', workflowId:'workflow',
    ...(job.conversationResponder ? {conversationResponder:job.conversationResponder, responderDigest:job.responderDigest,
      workflowApi:'managed',workflowDriver:'skill44-draft'} : {agentId:'agent'}), workflowDigest:'workflow-digest', pageContentDigest:'page-digest', skill44Receipt:'receipt',
    url:'https://' + p.domain + job.answers.path};
  const prepare = job.command === 'install' ? 'deployment-prepare' : 'deployment-resume-ready';
  if(job.conversationResponder){
    migrations.find(m=>m.id==='177')!.up(db);
    const gate = {...refs,operation:prepare,mode:'mutate',key:prepare,bindings};
    assert.throws(() => deployment(db,target,gate),/Review the managed workflow/);
    // Represent the already-approved operator record in the isolated database.
    const hash=digest('fictional intent');
    const receipt=db.prepare('INSERT INTO ats_events VALUES(?,?,?,?)');
    receipt.run(job.runId,'workflow-request',JSON.stringify({id:'request',hash}),Date.now());
    db.prepare(`INSERT INTO launch_approvals(approval_id,tenant_id,client_identity_ref,kind,plan_hash,scope,expires_at,source_message_ref,created_at)
      VALUES('fixture',?,?,'automation_write',?,?,?,'approval-request:request',?)`).run(target.tenantId,target.ownerSubject,'sha256:'+hash,
      JSON.stringify({location_id:target.locationId,action:'workflow-create',object_key:'demo'}),
      new Date(Date.now()+(stopAt==='expired'?-1000:60000)).toISOString(),new Date().toISOString());
    receipt.run(job.runId,'external-approved',JSON.stringify({hash,responderDigest:job.responderDigest,approvalId:'fixture'}),Date.now());
    for(const change of [{agentId:'other'},{translationReceipt:'other'},{responderDigest:digest('wrong')}])
      assert.throws(() => deployment(db,target,{...gate,bindings:{...bindings,...change}}));
  }
  const revoke = () => db.prepare("UPDATE launch_approvals SET revoked=1 WHERE approval_id='fixture'").run();
  for (const operation of [prepare, 'deployment-open']) {
    if(stopAt===operation)revoke();
    const gate = {...refs, operation, mode:'mutate', key:operation, bindings};
    deployment(db,target,gate);
    if(stopAt==='replay' && operation==='deployment-open'){
      revoke();
      deployment(db,target,{...gate,mode:'observe'});
      assert.fail('Revoked approval replayed an open receipt');
    }
  }
  if(stopAt==='publish')revoke();
  progress(db, target, {...refs, eventId:'publish', bindings:{...bindings, published:true}, final:'Published'});
  return job;
}

function signedInboundFixture(over: Record<string, any> = {}) {
  const nowMs = Date.now();
  const loc = p.locationId, contact = 'person', conv = 'thread', msg = 'signed-1';
  const from = '+12025550101', to = p.lines[0];
  const body = 'question ' + over.code;
  const event: Record<string, any> = {
    type:'InboundMessage', direction:'inbound', locationId:loc, contactId:contact, conversationId:conv,
    messageId:msg, dateAdded:new Date(nowMs).toISOString(), from, to, body,
    messageType:'TYPE_CUSTOM_SMS', messageTypeId:20, messageTypeString:'TYPE_CUSTOM_SMS',
    conversationProviderId:'provider-1', status:'delivered', ...over.event,
  };
  // The signed copy as HighLevel really sends an app text; the records below are unchanged by it.
  const signedCopy = over.measured ? {...event, messageType:'Custom', messageTypeId:undefined,
    messageTypeString:undefined, status:undefined, to:undefined, from:undefined} : event;
  const raw = Buffer.from(JSON.stringify(signedCopy));
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const kid = 'fixture-kid-1';
  const keyRecord = {kid, algorithm:'Ed25519',
    publicKey:publicKey.export({type:'spki', format:'pem'}).toString(), active:true,
    expiresAt:Math.floor(nowMs / 1000) + 3600};
  const keyring = path.join(tmpdir(), 'wire-1415-keyring-' + process.pid + '.json');
  writeFileSync(keyring, JSON.stringify({keys:{[kid]:keyRecord}}));
  const {type: _eventType, ...recordFields} = event;
  const record = {...recordFields, id:event.messageId};
  const permission = {locationId:loc, contactId:contact, conversationId:conv, receivingNumber:to,
    replyPermitted:true, globalDnd:false, smsDnd:false, locationSuppressed:false, smsOptOut:false,
    observedAtMs:nowMs, ...over.permission};
  const ownership = {locationId:loc, contactId:contact, conversationId:conv, receivingNumber:to,
    owner:'none', observedAtMs:nowMs, ...over.ownership};
  return {
    keyring, nowMs,
    payload: {
      rawBody:raw.toString('utf8'),
      signature:cryptoSign(null, raw, privateKey).toString('base64'),
      kid,
      message:{evidenceRef:'fixture:message:1', observedAtMs:nowMs, record},
      conversation:{evidenceRef:'fixture:conversation:1', observedAtMs:nowMs,
        record:{id:conv, locationId:loc, contactId:contact}},
      permission, ownership, nowMs,
      ...(over.delivery ? {delivery:over.delivery} : {}),
    },
  };
}

function withKeyring<T>(file: string, fn: () => T): T {
  const old = process.env.AD_TO_TEXT_GHL_KEYRING;
  process.env.AD_TO_TEXT_GHL_KEYRING = file;
  try { return fn(); } finally {
    if (old === undefined) delete process.env.AD_TO_TEXT_GHL_KEYRING; else process.env.AD_TO_TEXT_GHL_KEYRING = old;
    rmSync(file, {force:true});
  }
}

test('signed inbound runtime entry: exact signed custom-SMS join reaches events.incoming claim', () => {
  const {db, c, request} = fixture();
  submit(db, c, p, request);
  const job = publish(db);
  const code = c.prefix + '-A-6QX9T4K2MP';
  register(db, p, {visitScope:job.visitScope, origin:'https://page.example', code});
  const f = signedInboundFixture({code});
  withKeyring(f.keyring, () => {
    const outcome = acceptSignedInbound(db, p, f.payload as never);
    assert.equal(outcome.decision, 'claimed');
    assert.equal(outcome.campaignId, c.id);
  });
});

test('signed inbound claims the approved ad text with an unknown word and holds a stop beside the code', () => {
  const ad = 'Hi! I saw your ad about zzqx roofing.';
  for (const [words, decision] of [[ad, 'claimed'], ['buzz somebody else', 'ignore']]) {
    const {db, c, request} = fixture(false, ad);
    submit(db, c, p, request);
    const job = publish(db);
    const code = c.prefix + '-A-6QX9T4K2MP';
    register(db, p, {visitScope:job.visitScope, origin:'https://page.example', code});
    const f = signedInboundFixture({code, event:{body:words + "\nHere's my priority code: " + code}});
    withKeyring(f.keyring, () => assert.equal(acceptSignedInbound(db, p, f.payload as never).decision, decision, words));
  }
});

test('signed inbound runtime entry fails closed for conflicting custom-SMS subtype', () => {
  const {db, c, request} = fixture();
  submit(db, c, p, request);
  publish(db);
  const code = c.prefix + '-A-6QX9T4K2MP';
  const f = signedInboundFixture({code, event:{messageTypeString:'TYPE_SMS'}});
  withKeyring(f.keyring, () => {
    assert.throws(() => acceptSignedInbound(db, p, f.payload as never),
      (e: unknown) => e instanceof Issue);
  });
});

test('mergeInboundAuthority derives the canonical permission flags from exact scoped readback', () => {
  const joined = {event:{locationId:'loc', contactId:'person', conversationId:'thread', messageId:'m',
    to:'+12025550123', body:'hello', atMs:1000, pilot:false},
    messageRecord:{status:'delivered'}} as never;
  const permission = {locationId:'loc', contactId:'person', conversationId:'thread', receivingNumber:'+12025550123',
    replyPermitted:true, globalDnd:false, smsDnd:false, locationSuppressed:false, smsOptOut:false, observedAtMs:5000};
  const ownership = {locationId:'loc', contactId:'person', conversationId:'thread', receivingNumber:'+12025550123',
    owner:'none', observedAtMs:5000};
  assert.deepEqual(mergeInboundAuthority(joined, permission, ownership, 5000),
    {replyPermitted:true, suppressed:false, optOut:false, owner:'none'});
  assert.deepEqual(mergeInboundAuthority(joined, {...permission, smsOptOut:true}, ownership, 5000),
    {replyPermitted:false, suppressed:true, optOut:true, owner:'none'});
  assert.throws(() => mergeInboundAuthority(joined, {...permission, observedAtMs:1}, ownership, 5000));
  assert.throws(() => mergeInboundAuthority(joined, {...permission, locationId:'other'}, ownership, 5000));
  assert.throws(() => mergeInboundAuthority(joined, permission, {...ownership, owner:'unknown'}, 5000));
  assert.throws(() => mergeInboundAuthority(joined, permission, {...ownership,activeAgentId:'existing'}, 5000), /conflicts/);
  assert.equal(mergeInboundAuthority(joined, {...permission,smsOptOut:true}, {...ownership,activeAgentId:'existing'}, 5000).optOut,true);
});

test('a held text stops the reply without recording an opt-out', () => {
  const read = {locationId:'loc', contactId:'person', conversationId:'thread', receivingNumber:'+12025550123',
    observedAtMs:5000};
  const merge = (body: string, prefix = 'BR7K') => mergeInboundAuthority({event:{...read, to:read.receivingNumber,
    messageId:'m', body, atMs:1000, pilot:false}, messageRecord:{status:'delivered'}} as never,
    {...read, replyPermitted:true, globalDnd:false, smsDnd:false, locationSuppressed:false, smsOptOut:false},
    {...read, owner:'none'}, 5000, prefix);
  for (const [body, replyPermitted, stop] of [['can I stop by?', false, false], ['please remove me', false, false],
      ['BR7K-A-TEST234567 please remove me', false, false], ['STOP', false, true], ['BR7K-A-TEST234567 can I stop by?', false, false],
      ['BR7K-A-TEST234567 how much is it?', true, false],
      ['what time?', true, false]] as const) {
    assert.deepEqual(merge(body), {replyPermitted, suppressed:stop, optOut:stop, owner:'none'}, body);
  }
});

test('sms type gate accepts both reviewed SMS spellings and rejects conflict/unknown', () => {
  assert.equal(smsMessageTypeId({messageType:'TYPE_CUSTOM_SMS', messageTypeId:20, messageTypeString:'TYPE_CUSTOM_SMS'}), 20);
  assert.equal(smsMessageTypeId({messageType:'SMS', messageTypeId:2}), 2);
  assert.equal(smsMessageTypeId({messageType:'TYPE_CUSTOM_SMS', messageTypeId:2, messageTypeString:'TYPE_CUSTOM_SMS'}), null);
  assert.equal(smsMessageTypeId({messageType:'WHATSAPP'}), null);
});

function validDraft() {
  const conditions = [
    {conditionType:'custom_webhook', conditionSubType:'1.response.decision', conditionOperator:'==', conditionValue:'claimed'},
    {conditionType:'custom_webhook', conditionSubType:'1.response.campaignId', conditionOperator:'==', conditionValue:'campaign-one'},
    {conditionType:'custom_webhook', conditionSubType:'1.response.revision', conditionOperator:'==', conditionValue:'4'},
  ];
  return {
    scope:{campaignId:'campaign-one', revision:4},
    draft:{templates:[
      {type:'if_else', attributes:{operator:'and', branches:[{name:'claimed', segments:[{operator:'and', conditions}]}]}},
      {type:'custom_webhook', attributes:{webhookResponse:{status:200, data:{decision:'claimed',
        campaignId:'campaign-one', revision:'4', code:'TEST-CODE', variant:'U'}}}},
    ]},
  };
}

test('workflow runtime draft validation is wired to the saved approval seam and fails closed', () => {
  const good = validDraft();
  assert.deepEqual(validateWorkflowRuntimeDraft(good), {ok:true});
  const extra = validDraft();
  (extra.draft.templates[0].attributes.branches[0].segments[0].conditions as any[]).push({
    conditionType:'contact_detail', conditionSubType:'contact.email', conditionOperator:'==', conditionValue:'owner@example.test'});
  assert.equal(validateWorkflowRuntimeDraft(extra).ok, false);
  const badReply = validDraft();
  (badReply.draft.templates[1].attributes.webhookResponse as any).data.decision = 'review';
  assert.equal(validateWorkflowRuntimeDraft(badReply).ok, false);
  const missing = validDraft();
  (missing.draft.templates as any[]).splice(1, 1);
  assert.equal(validateWorkflowRuntimeDraft(missing).ok, false);
});

test('shared receiving number: signed body Priority Code prefix disambiguates exactly one live route', () => {
  const {db, c, request} = fixture();
  submit(db, c, p, request);
  publish(db);
  const code = c.prefix + '-A-6QX9T4K2MP';
  reportRoutes(db, p, {pilot:p.pilotOnly, contactDigest:digest(JSON.stringify([...(p.pilotContactIds || [])].sort())),
    observed:Date.now() + 5, routes:[
      {campaignId:c.id, prefix:c.prefix, number:p.lines[0], revision:c.revision, expires:Date.now() + 90000},
      {campaignId:'other-campaign', prefix:'ZZZZ', number:p.lines[0], revision:1, expires:Date.now() + 90000},
    ]});
  const chosen = resolveSignedInboundRoute(db, p, {to:p.lines[0], locationId:p.locationId, body:'hello ' + code}, null, Date.now());
  assert.equal(chosen?.campaignId, c.id);
  assert.equal(resolveSignedInboundRoute(db, p, {to:p.lines[0], locationId:p.locationId, body:'hello there'}, null, Date.now()), null);
});

test('events/inbound classifier: exact marked envelope only, legacy stays legacy, malformed envelope fails closed', () => {
  const signedInbound = {rawBody:'{}', signature:'sig', kid:'kid', message:{}, conversation:{}, permission:{}, ownership:{}};
  assert.equal(classifySignedInboundBody({schema:SIGNED_INBOUND_ENVELOPE_SCHEMA, signedInbound,
    serviceScope:{}, requestNonce:'0123456789abcdef0123456789abcdef'}), 'signed');
  assert.equal(classifySignedInboundBody({campaignId:'c', messageId:'m', body:'hi'}), 'legacy');
  assert.equal(classifySignedInboundBody({schema:'other', signedInbound}), 'invalid');
  assert.equal(classifySignedInboundBody({signedInbound}), 'invalid');
  assert.equal(classifySignedInboundBody({schema:SIGNED_INBOUND_ENVELOPE_SCHEMA, signedInbound, campaignId:'c'}), 'invalid');
  assert.equal(classifySignedInboundBody({schema:SIGNED_INBOUND_ENVELOPE_SCHEMA, signedInbound:{...signedInbound, route:'x'}}), 'invalid');
  assert.equal(classifySignedInboundBody({schema:SIGNED_INBOUND_ENVELOPE_SCHEMA, signedInbound:null}), 'invalid');
});

test('edge6 keeps exactly 7 service roles and 22 destinations (setup-approval the 22nd); no signed-inbound action or path', () => {
  assert.equal(Object.entries(actions).filter(([, list]) => list.length > 0).length, 7);
  assert.ok(actions.WRITER.includes('setup-approval'));
  assert.equal(Object.values(actions).flat().filter(a => a !== 'setup-approval').length, 21, 'only setup-approval was added to the 21');
  assert.equal(Object.values(actions).flat().length, 22);
  assert.equal(Object.values(actions).some(list => list.includes('signed-inbound')), false);
  assert.equal(existsSync('src/app/api/ad-to-text/signed-inbound'), false);
});

test('production envelope ignores caller nowMs (server time authoritative); acceptSignedInbound unit injection remains', () => {
  const signedInbound = {rawBody:'{}', signature:'sig', kid:'kid', message:{}, conversation:{}, permission:{}, ownership:{}, nowMs:123};
  assert.equal(classifySignedInboundBody({schema:SIGNED_INBOUND_ENVELOPE_SCHEMA, signedInbound}), 'signed');
  const payload = signedInboundServerTimePayload(signedInbound);
  assert.equal(Object.hasOwn(payload, 'nowMs'), false);
  assert.equal(payload.rawBody, '{}');
});

test('signed OpenClaw inbound creates a scoped one-use handoff, revoked on takeover or STOP', () => {
  const {db, c, request:plan} = fixture();
  db.exec(schema);
  runMigrations(db);
  db.prepare('INSERT INTO companies(id,name,slug) VALUES(?,?,?)').run(p.companyId,p.companyName,p.companyId);
  db.prepare('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)')
    .run(p.workspaceId,'Sales',p.workspaceId,p.companyId);
  const keys = Object.fromEntries(Object.keys(actions).map(k => [k, randomBytes(32).toString('hex')]));
  const locations = JSON.stringify([{...p, guideBase:'/api/ad-to-text/guides', conversationResponder:'openclaw',openclawAgentId:'signed-worker'}]);
  const services = JSON.stringify([{scope:scope(p), keys}]);
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  const grant = {centralOrigin:'https://central.example', schema:'ats.release.v1', channel:'production',
    profileHash:digest(locations), serviceHash:digest(services), ccRevision:'b'.repeat(40), onboardingRevision:'a'.repeat(40),
    recordHash:digest('record'), guideHash:digest('guides')};
  const rawGrant = JSON.stringify(grant);
  const overrides = {AD_TO_TEXT_LOCATIONS:locations, AD_TO_TEXT_SERVICE_KEYS:services, MC_INSTALLATION_ID:p.installationId,
    AD_TO_TEXT_RELEASE:rawGrant, AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({format:'pem',type:'spki'}).toString(),
    AD_TO_TEXT_RELEASE_SIGNATURE:cryptoSign(null, Buffer.from(rawGrant), privateKey).toString('base64'),
    AD_TO_TEXT_CENTRAL_ORIGIN:grant.centralOrigin, AD_TO_TEXT_CC_REVISION:grant.ccRevision,
    AD_TO_TEXT_ONBOARDING_REVISION:grant.onboardingRevision};
  const previous = Object.keys(overrides).map(k => [k,process.env[k]] as const);
  try {
    Object.assign(process.env,overrides);
    const current = profile(p.companyId);
    submit(db,c,current,{...plan,approvals:{...approvals,nativeTranslation:false}});
    assert.equal(lease(db,p,{namePolicyVersion:'2'}).job,null);
    const job = publish(db,current);
    const code = c.prefix + '-A-6QX9T4K2MP';
    register(db,current,{visitScope:job.visitScope,origin:'https://page.example',code});
    const f = signedInboundFixture({code});
    const event = JSON.parse(f.payload.rawBody);
    const early = incoming(db,current,{...event,provider:'ghl',pilot:false,atMs:f.nowMs,channel:'SMS',
      replyPermitted:true,suppressed:false,optOut:false,owner:'none',campaignId:c.id,revision:c.revision});
    assert.equal(early.decision,'record-only');
    assert.equal(db.prepare('SELECT 1 FROM ats_message').get(),undefined);
    const issued = withKeyring(f.keyring, () => {
      const accept = db.transaction(() => acceptSignedInbound(db, current, f.payload as never));
      const result = accept.immediate();
      assert.equal(result.decision,'handoff');
      assert.equal(accept.immediate().decision,'ignore');
      return result;
    });
    const request = {claimId:issued.claimId, conversationResponder:'openclaw', locationId:current.locationId,
      campaignId:c.id, revision:c.revision, contactId:event.contactId, conversationId:event.conversationId,
      messageId:event.messageId, receivingNumber:event.to, phone:event.from, messageBody:event.body};
    const send = (operation:string, extra:Record<string,unknown>={}, selected=current) => {
      const raw = JSON.stringify({schema:HANDOFF_REQUEST, operation, ...request, serviceScope:scope(current),
        requestNonce:randomBytes(16).toString('hex'), ...extra});
      const stamp = String(Math.floor(Date.now()/1000));
      const sig = createHmac('sha256',keys.EVENT).update(['ats.v2','events/inbound',stamp,raw].join('\n')).digest('hex');
      const headers = new Headers({'x-ats-time':stamp,'x-ats-signature':sig});
      authenticate(headers,selected,'EVENT','events/inbound',raw);
      const body = JSON.parse(raw);
      return db.transaction(() => {
        consume(db,selected,'EVENT',body);
        return consumeHandoff(db,selected,body);
      }).immediate();
    };
    assert.throws(() => send('handoff-check'));
    for(const key of Object.keys(request))assert.throws(() => send('handoff',{[key]:'changed'}));
    assert.throws(() => send('handoff',{serviceScope:{...scope(current),tenantId:'other'}}));
    assert.throws(() => send('handoff',{},p));
    assert.throws(() => send('handoff',{},{...current,conversationResponder:'crm_sender_pro'}));
    function follow(id:string,body:string,ownership={},eventChange={}){
      const next=signedInboundFixture({event:{messageId:id,body,...eventChange},ownership});
      const result=withKeyring(next.keyring,()=>db.transaction(() => acceptSignedInbound(db,current,next.payload as never)).immediate());
      return {result,event:JSON.parse(next.payload.rawBody)};
    }
    assert.equal(follow('before','Are you there?').result.decision,'ignore');
    assert.equal(transfer().accepted,false); // A pending claim does not establish an accepted thread.
    const proof = send('handoff');
    assert.equal(proof.schema,'ats.responder-handoff.v1');
    assert.equal(proof.releaseDigest,digest(rawGrant));
    assert.deepEqual(send('handoff-check'),proof);
    assert.throws(() => send('handoff'));
    db.prepare("UPDATE ats_owner SET owner='human'").run();
    assert.throws(() => send('handoff-check'));
    db.prepare("UPDATE ats_owner SET owner='openclaw_inbound'").run();
    db.prepare('UPDATE ats_responder_claim SET expires=0').run();
    assert.throws(() => send('handoff-check'));
    db.prepare('UPDATE ats_responder_claim SET expires=?').run(proof.expiresAtUnix);
    const withdrawn = signedInboundFixture({event:{body:'thanks',messageId:'no-2'},permission:{replyPermitted:false}});
    withKeyring(withdrawn.keyring, () => {
      const check = db.transaction(() => {
        acceptSignedInbound(db,current,withdrawn.payload as never);
        assert.equal(transfer().accepted,false);
        assert.throws(() => send('handoff-check'));
        throw new Error('rollback fixture');
      });
      assert.throws(() => check.immediate(),/rollback fixture/);
    });
    assert.deepEqual(send('handoff-check'),proof);
    assert.equal(proof.priorityCodeMatched,true);
    assert.equal(follow('unknown','Priority Code: ???').result.decision,'ignore');
    assert.equal(follow('different','Can you help?',{},{from:'+12025550102'}).result.decision,'ignore');
    // Another campaign's code is not known to be ordinary: the contact is held and the thread is given up.
    assert.throws(()=>db.transaction(()=>{
      assert.equal(follow('other-prefix','AB12-A-4VGTGX6MA3').result.decision,'ignore');
      assert.equal(follow('after-held','When is it?').result.decision,'ignore');
      throw new Error('rollback-held');
    }).immediate(),/rollback-held/);
    const next=follow('question','When is it?');
    assert.equal(next.result.decision,'handoff');
    const followRequest={...request,messageId:next.event.messageId,messageBody:next.event.body,claimId:next.result.claimId};
    assert.throws(()=>send('handoff',{...followRequest,messageBody:event.body}));
    const followProof=send('handoff',followRequest);
    assert.equal(followProof.priorityCodeMatched,false);
    assert.equal(followProof.continuationVerified,true);
    assert.deepEqual(send('handoff-check',followRequest),followProof);
    assert.throws(()=>send('handoff',followRequest));
    assert.equal(follow('question',next.event.body,{},{dateAdded:next.event.dateAdded}).result.decision,'ignore');
    const repeat=follow('repeat',event.body,{owner:'openclaw',activeAgentId:'signed-worker'});
    assert.equal(repeat.result.decision,'handoff');
    const repeatRequest={...request,claimId:repeat.result.claimId,messageId:repeat.event.messageId};
    const repeatProof=send('handoff',repeatRequest);
    assert.equal(repeatProof.priorityCodeMatched,true);
    assert.equal(repeatProof.continuationVerified,undefined);
    assert.throws(()=>send('handoff',repeatRequest));
    for(const owner of [{owner:'openclaw'},{owner:'openclaw',activeAgentId:'someone-else'},{owner:'human'}]){
      assert.throws(()=>db.transaction(()=>{
        assert.equal(follow('conflict','When is it?',owner).result.decision,'ignore');
        assert.throws(()=>send('handoff-check',repeatRequest));
        assert.equal(follow('after-conflict','When is it?').result.decision,'ignore');
        throw new Error('rollback-owned');
      }).immediate(),/rollback-owned/);
    }
    // The authenticated EVENT route processes both records atomically.
    function transfer(selected=current, extra={}) {
      const body={kind:'handoff',eventId:randomBytes(12).toString('hex'),objectId:'request',contactId:event.contactId,
        conversationId:event.conversationId,campaignId:c.id,locationId:current.locationId,provider:'ghl',
        confirmed:true,atMs:Date.now(),pilot:false,revision:job.revision,...extra};
      return db.transaction(()=>{
        const receipt=outcome(db,selected,body);
        if(receipt.accepted)recordHandoff(db,c,body);
        return receipt;
      }).immediate();
    }
    assert.throws(()=>db.transaction(()=>{
      assert.equal(transfer().accepted,true);
      assert.throws(()=>send('handoff-check',repeatRequest));
      const task=db.prepare("SELECT result_location FROM tasks WHERE id LIKE 'ats-handoff-%'").get() as {result_location:string};
      assert.equal(new URL(task.result_location,'https://private.example').searchParams.get('revision'),String(job.revision));
      assert.equal(reminders(db,current,{}).notices.length,0);
      const {due}=db.prepare('SELECT due FROM ats_handoff WHERE campaign=?').get(c.id) as {due:number};
      assert.ok(due>Date.now()+29*60_000);
      db.prepare('UPDATE ats_handoff SET due=0 WHERE campaign=?').run(c.id);
      assert.equal(reminders(db,{...current,pilotOnly:true},{}).notices.length,0);
      assert.deepEqual(reminders(db,current,{}).notices.map(n=>[n.role,n.assignee]),[['backup','Support']]);
      assert.equal(reminders(db,current,{}).notices.length,0);
      throw new Error('rollback transfer');
    }).immediate(),/rollback transfer/);
    assert.throws(()=>transfer(current,{pilot:true}));
    assert.throws(()=>transfer(current,{provider:'other'}));
    assert.equal(transfer({...current,conversationResponder:'crm_sender_pro'}).accepted,false);
    const stop = signedInboundFixture({event:{body:'STOP',messageId:'stop-2'}});
    withKeyring(stop.keyring, () => acceptSignedInbound(db,current,stop.payload as never));
    assert.equal(transfer().accepted,false);
    assert.equal(db.prepare('SELECT 1 FROM ats_handoff').get(),undefined);
    assert.throws(() => send('handoff-check'));
  } finally {
    for(const [k,v] of previous)if(v===undefined)delete process.env[k];else process.env[k]=v;
    db.close();
  }
});

for(const stopAt of ['expired','deployment-prepare','deployment-open','replay','publish'] as const){
  test('managed workflow approval must remain current at '+stopAt, () => {
    const {db,c,request}=fixture();
    const target:Profile={...p,conversationResponder:'openclaw'};
    submit(db,c,target,{...request,approvals:{...approvals,nativeTranslation:false}});
    assert.throws(()=>publish(db,target,stopAt),/Review the managed workflow/);
    const expectedGates = stopAt==='deployment-open' ? 1 : (stopAt==='replay'||stopAt==='publish') ? 2 : 0;
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM ats_events WHERE eventId LIKE 'gate:%'").get(),{n:expectedGates});
    assert.deepEqual(db.prepare('SELECT live FROM ats_campaign WHERE id=?').get(c.id),{live:null});
  });
}

test('managed CRM Sender Pro can publish a guard-only campaign without a bot or second dispatcher', () => {
  const {db,c,request} = fixture();
  const target:Profile = {...p,conversationResponder:'crm_sender_pro'};
  assert.throws(() => submit(db,c,target,request));
  submit(db,c,target,{...request,approvals:{...approvals,nativeTranslation:false}});
  assert.equal(lease(db,{...p,conversationResponder:'openclaw'},{namePolicyVersion:'2'}).job,null);
  const job = publish(db,target);
  const code = c.prefix + '-A-6QX9T4K2MP';
  register(db,target,{visitScope:job.visitScope,origin:'https://page.example',code});
  const f=signedInboundFixture({code,ownership:{owner:'crm_sender_pro'}});
  const result=withKeyring(f.keyring, () => acceptSignedInbound(db,target,f.payload as never));
  assert.equal(result.decision,'record-only');
  assert.equal(db.prepare('SELECT 1 FROM ats_responder_claim').get(),undefined);
  assert.equal(db.prepare('SELECT 1 FROM ats_owner').get(),undefined);
  const body={to:job.number,locationId:job.locationId,campaignId:job.campaignId,revision:job.revision,
    pilot:job.pilotOnly,messageId:'{{message.id}}',contactId:'{{contact.id}}',conversationId:'{{conversation.id}}'};
  const guard={id:'guard',type:'custom_webhook',order:0,parentKey:null,next:'end',
    attributes:{method:'POST',url:'https://fixture.example/v1/guard',body}};
  const end={id:'end',order:1,parentKey:'guard',type:'end',attributes:{}};
  const intent={conversationResponder:job.conversationResponder,responderDigest:job.responderDigest,
    draft:{templates:[guard,end]}};
  const savedUrl=process.env.AD_TO_TEXT_GUARD_URL, savedFields=process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS;
  try {
    const fields={messageId:body.messageId,contactId:body.contactId,conversationId:body.conversationId};
    process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS=JSON.stringify(fields);
    delete process.env.AD_TO_TEXT_GUARD_URL;
    assert.equal(validateExternalWorkflow(intent,job),false);
    process.env.AD_TO_TEXT_GUARD_URL=guard.attributes.url;
    delete process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS;
    assert.equal(validateExternalWorkflow(intent,job),false);
    for(const invalid of ['not-json','{}',JSON.stringify({...fields,contactId:fields.messageId})]){
      process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS=invalid;
      assert.equal(validateExternalWorkflow(intent,job),false);
    }
    process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS=JSON.stringify(fields);
    assert.equal(validateExternalWorkflow(intent,job),true);
    const check=(changes:object)=>validateExternalWorkflow({...intent,
      draft:{templates:[{...guard,attributes:{...guard.attributes,...changes}},end]}},job);
    assert.equal(check({url:'https://other.example/v1/guard'}),false);
    for(const key of Object.keys(fields))assert.equal(check({body:{...body,[key]:'other'}}),false);
    assert.equal(check({body:{...body,messageId:body.contactId,contactId:body.messageId}}),false);
    assert.equal(check({GUARD_BODY:{}}),false);
    assert.equal(check({body:{rawData:JSON.stringify(body),keyValueData:[],contentType:'application/json'}}),true);
    assert.equal(check({body:{rawData:body,messageId:'other'}}),false);
    for(const change of [{conversationResponder:'openclaw'},{responderDigest:digest('wrong')},{translationReceipt:'fake'},
      {draft:{templates:[guard,{...end,type:'update_conversation_ai_status'}]}},
      {draft:{templates:[guard,end,end]}},{draft:{templates:[{...guard,next:'other'},end]}}])
      assert.equal(validateExternalWorkflow({...intent,...change},job),false);
  } finally {
    if(savedUrl===undefined)delete process.env.AD_TO_TEXT_GUARD_URL;else process.env.AD_TO_TEXT_GUARD_URL=savedUrl;
    if(savedFields===undefined)delete process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS;else process.env.AD_TO_TEXT_GUARD_MESSAGE_FIELDS=savedFields;
    db.close();
  }
});

test('mapped outcomes require the active conversation owner at read and at delivery', () => {
  for (const external of [false,true]) {
    const {db,c,request}=fixture(external);
    try {
      const target:Profile=external?{...p,conversationResponder:'openclaw'}:p;
      submit(db,c,target,{...request,approvals:{...approvals,nativeTranslation:!external}});
      const job=publish(db,target);
      const code=c.prefix+'-A-6QX9T4K2MP';
      register(db,target,{visitScope:job.visitScope,origin:'https://page.example',code});
      const atMs=Date.now();
      const scope={campaignId:c.id,revision:job.revision,locationId:c.location,contactId:'one',
        conversationId:'thread',pilot:false,provider:'ghl',atMs,confirmed:true};
      const start=db.transaction(()=>incoming(db,target,{...scope,body:code,messageId:'start',channel:'SMS',
        direction:'inbound',from:'+12025550128',to:job.number,replyPermitted:true,suppressed:false,
        optOut:false,owner:'none'},external?atMs+60000:0));
      const release=process.env.AD_TO_TEXT_RELEASE;
      try {
        if (external) process.env.AD_TO_TEXT_RELEASE='fixture-release';
        assert.equal(start.immediate().decision,external?'handoff':'claimed');
      } finally {
        if (release===undefined) delete process.env.AD_TO_TEXT_RELEASE;
        else process.env.AD_TO_TEXT_RELEASE=release;
      }
      const read=()=>readOutcomeMapping(db,target,{...scope,schema:'ats.outcome-mapping.v1'});
      const kind=external?'qualified':'assisted';
      const result=(letter:string)=>{
        const ref=letter.repeat(64),eventId=kind+':'+ref;
        return {...scope,kind,objectId:external?'one':'step',eventId,
          evidence:{schema:'ats.outcome-evidence.v1',companyId:p.companyId,locationId:c.location,
            campaignId:c.id,revision:job.revision,conversationId:'thread',contactId:'one',eventId,
            source:'ghl',kind,atMs,evidenceRef:'ghl:'+ref}};
      };
      assert.equal(read().plan.goal,external?'qualify':'guide');
      assert.deepEqual(outcome(db,target,result('a')),{accepted:true});
      for (const changed of ['human','suppressed',external?'native_ghl':'openclaw_inbound']) {
        db.prepare('UPDATE ats_owner SET owner=?').run(changed);
        assert.throws(read,/No active mapped observation/);
      }
      db.prepare('UPDATE ats_owner SET owner=?').run(external?'openclaw_inbound':'native_ghl');
      db.prepare("UPDATE ats_owner SET thread='other'").run();
      assert.throws(read,/No active mapped observation/);
      db.prepare("UPDATE ats_owner SET thread='thread'").run();
      assert.equal(read().plan.goal,job.goal);
      assert.equal(outcome(db,target,{...scope,kind:'closed',eventId:'close',objectId:'thread'}).accepted,true);
      assert.equal(db.prepare('SELECT 1 FROM ats_owner').get(),undefined);
      assert.throws(read,/No active mapped observation/);
      assert.deepEqual(outcome(db,target,result('b')),{accepted:false,review:true});
      assert.deepEqual(outcome(db,target,result('a')),{accepted:false,duplicate:true});
      assert.equal((db.prepare('SELECT COUNT(*) n FROM ats_outcome WHERE kind=?').get(kind) as {n:number}).n,1);
    } finally { db.close(); }
  }
});

// A published campaign plus a signed-inbound sender whose webhook and readbacks are all `age` old.
function live() {
  const {db, c, request} = fixture();
  submit(db, c, p, request);
  const job = publish(db);
  const code = c.prefix + '-A-6QX9T4K2MP';
  register(db, p, {visitScope:job.visitScope, origin:'https://page.example', code});
  const send = (messageId:string, body:string, age=0, over:Record<string,any>={}) => {
    const at = Date.now() - age;
    const f = signedInboundFixture({event:{body, messageId, dateAdded:new Date(at).toISOString(), ...over.event},
      permission:{observedAtMs:at, ...over.permission}, ownership:{observedAtMs:at}});
    f.payload.message.observedAtMs = f.payload.conversation.observedAtMs = at;
    return withKeyring(f.keyring, () => db.transaction(() =>
      acceptSignedInbound(db, p, signedInboundServerTimePayload(f.payload) as never)).immediate());
  };
  const owners = () => db.prepare('SELECT owner FROM ats_owner').all();
  return {db, c, job, code, send, owners};
}
const LATE = [125_000, 3 * 86_400_000];

for (const [name, body, over] of [
  ['a stop word', 'STOP', {}],
  ['an opt_out status', 'no more', {event:{status:'opt_out'}}],
  ['a CRM opt-out readback', 'remove me', {permission:{smsOptOut:true}}],
] as const) {
  test('a late stop blocks the contact however late it arrives: ' + name, () => {
    for (const age of LATE) {
      const {db, code, send, owners} = live();
      assert.equal(send('late-stop', body, age, over).decision, 'ignore');
      assert.deepEqual(owners(), [{owner:'suppressed'}]);
      assert.notEqual(send('next', 'question ' + code).decision, 'claimed');
      db.close();
    }
  });
}

test('normal texts keep the two-minute limit', () => {
  for (const age of LATE) {
    const {db, code, send, owners} = live();
    assert.throws(() => send('late-question', 'question ' + code, age), /outside-live-window/);
    assert.deepEqual(owners(), []);
    db.close();
  }
});

test('a stop sent before a claimed text but arriving after it still blocks the contact', () => {
  for (const age of [1_000, ...LATE]) {
    const {db, code, send, owners} = live();
    assert.equal(send('claimed', 'question ' + code).decision, 'claimed');
    send('earlier-stop', 'STOP', age);
    assert.deepEqual(owners(), [{owner:'suppressed'}]);
    db.close();
  }
});

test('a stop from an unknown contact on a shared line is still recorded', () => {
  const {db, c, job, send, owners} = live();
  reportRoutes(db, p, {pilot:p.pilotOnly, contactDigest:digest('[]'), observed:Date.now() + 5, routes:[
    {campaignId:c.id, prefix:c.prefix, number:p.lines[0], revision:job.revision, expires:Date.now() + 90000},
    {campaignId:'other-campaign', prefix:'ZZZZ', number:p.lines[0], revision:1, expires:Date.now() + 90000},
  ]});
  send('shared-stop', 'STOP');
  assert.deepEqual(owners(), [{owner:'suppressed'}]);
  db.close();
});

// ---- the inbound-app-account record through the real runtime entry ----
const APP = JSON.parse(readFileSync('tests/fixtures/inbound-app-account.json', 'utf8'));
const APP_NAME: string = APP.delivery.recipientLabel;

function appDelivery(dateAdded: string, observedAtMs: number) {
  return {...APP.delivery, locationId:p.locationId, contactId:'person', conversationId:'thread', messageId:'signed-1',
    from:'+12025550101', conversationProviderId:'provider-1', dateAdded, observedAtMs};
}

// One fresh campaign, one app text: the signed copy names the account, the posted record the route number.
function appText(body?: (code: string) => string, measured = false) {
  const {db, c, request} = fixture();
  submit(db, c, p, request);
  const job = publish(db);
  const code = c.prefix + '-A-6QX9T4K2MP';
  register(db, p, {visitScope:job.visitScope, origin:'https://page.example', code});
  const f = signedInboundFixture({code, measured, event:{to:APP_NAME, ...(body ? {body:body(code)} : {})}});
  f.payload.message.record.to = p.lines[0];
  const delivery = appDelivery(new Date(f.nowMs).toISOString(), f.nowMs);
  return {db, c, run:() => withKeyring(f.keyring, () => acceptSignedInbound(db, p, {...f.payload, delivery} as never))};
}

test('an app text with an app-account record is claimed on the one route number', () => {
  const {c, run} = appText();
  const outcome = run();
  assert.equal(outcome.decision, 'claimed');
  assert.equal(outcome.campaignId, c.id);
  assert.doesNotMatch(JSON.stringify(outcome), /received on/i);
});

test('an app text whose code names no campaign is not claimed', () => {
  assert.equal(appText().run().decision, 'claimed'); // control
  const {run} = appText(() => 'question ZZZZ-A-6QX9T4K2MP');
  let decision = 'refused';
  try { decision = run().decision; } catch (e) { assert.ok(e instanceof Issue); }
  assert.notEqual(decision, 'claimed');
});

test('a STOP under the account name suppresses the contact and claims nothing', () => {
  const {db, run} = appText(() => 'STOP');
  assert.notEqual(run().decision, 'claimed');
  assert.deepEqual(db.prepare('SELECT owner FROM ats_owner WHERE location=? AND contact=?').all(p.locationId, 'person'),
    [{owner:'suppressed'}]);
});

test('an app text picks a line only when the location has one route number', () => {
  const two: Profile = {...p, lines:['+12025550123', '+12025550199']};
  const db = setup(new Database(':memory:'));
  let observed = Date.now();
  const resolve = (...routes: [string, string, string][]) => {
    reportRoutes(db, two, {pilot:two.pilotOnly, contactDigest:digest(JSON.stringify([])), observed:observed++,
      routes:routes.map(([campaignId, prefix, number]) => ({campaignId, prefix, number, revision:1, expires:Date.now() + 90000}))});
    return resolveSignedInboundRoute(db, two, {to:APP_NAME, locationId:two.locationId, body:'hello WXYZ-A-6QX9T4K2MP'},
      appDelivery(new Date().toISOString(), Date.now()) as never, Date.now(), two.lines[0]);
  };
  const one = resolve(['one', 'WXYZ', two.lines[0]]);
  assert.equal(one?.number, two.lines[0]); // control
  assert.equal(one?.messageRead, 'managed');
  assert.equal(resolve(['one', 'WXYZ', two.lines[0]], ['two', 'QRST', two.lines[0]])?.campaignId, 'one');
  assert.equal(resolve(['one', 'WXYZ', two.lines[0]], ['two', 'WXYZ', two.lines[0]]), null); // one code, two campaigns
  assert.equal(resolve(['one', 'WXYZ', two.lines[0]], ['two', 'QRST', two.lines[1]]), null); // two route numbers
});

// The same installation with an outside responder enrolled, set up as in the hand-off test above.
function withOutsideResponder(fn:(db: ReturnType<typeof setup>, current: Profile, code: string) => void) {
  const {db, c, request:plan} = fixture();
  db.exec(schema);
  runMigrations(db);
  db.prepare('INSERT INTO companies(id,name,slug) VALUES(?,?,?)').run(p.companyId,p.companyName,p.companyId);
  db.prepare('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)').run(p.workspaceId,'Sales',p.workspaceId,p.companyId);
  const keys = Object.fromEntries(Object.keys(actions).map(k => [k, randomBytes(32).toString('hex')]));
  const locations = JSON.stringify([{...p, guideBase:'/api/ad-to-text/guides', conversationResponder:'openclaw',openclawAgentId:'signed-worker'}]);
  const services = JSON.stringify([{scope:scope(p), keys}]);
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  const grant = {centralOrigin:'https://central.example', schema:'ats.release.v1', channel:'production',
    profileHash:digest(locations), serviceHash:digest(services), ccRevision:'b'.repeat(40), onboardingRevision:'a'.repeat(40),
    recordHash:digest('record'), guideHash:digest('guides')};
  const rawGrant = JSON.stringify(grant);
  const overrides = {AD_TO_TEXT_LOCATIONS:locations, AD_TO_TEXT_SERVICE_KEYS:services, MC_INSTALLATION_ID:p.installationId,
    AD_TO_TEXT_RELEASE:rawGrant, AD_TO_TEXT_RELEASE_PUBLIC_KEY:publicKey.export({format:'pem',type:'spki'}).toString(),
    AD_TO_TEXT_RELEASE_SIGNATURE:cryptoSign(null, Buffer.from(rawGrant), privateKey).toString('base64'),
    AD_TO_TEXT_CENTRAL_ORIGIN:grant.centralOrigin, AD_TO_TEXT_CC_REVISION:grant.ccRevision,
    AD_TO_TEXT_ONBOARDING_REVISION:grant.onboardingRevision};
  const previous = Object.keys(overrides).map(k => [k,process.env[k]] as const);
  try {
    Object.assign(process.env,overrides);
    const current = profile(p.companyId);
    submit(db,c,current,{...plan,approvals:{...approvals,nativeTranslation:false}});
    const job = publish(db,current);
    const code = c.prefix + '-A-6QX9T4K2MP';
    register(db,current,{visitScope:job.visitScope,origin:'https://page.example',code});
    fn(db,current,code);
  } finally {
    for(const [k,v] of previous) { if(v===undefined) delete process.env[k]; else process.env[k]=v; }
  }
}

test('an app text is never handed to an outside responder, and says why', () => {
  withOutsideResponder((db, current, code) => {
    const f = signedInboundFixture({code, event:{to:APP_NAME}});
    f.payload.message.record.to = p.lines[0];
    const delivery = appDelivery(new Date(f.nowMs).toISOString(), f.nowMs);
    let decision = 'refused', reason = '';
    withKeyring(f.keyring, () => {
      try {
        const outcome = db.transaction(() => acceptSignedInbound(db, current, {...f.payload, delivery} as never)).immediate();
        decision = outcome.decision; reason = outcome.reason ?? '';
      } catch (e) { assert.ok(e instanceof Issue); reason = e.message; }
    });
    assert.notEqual(decision, 'handoff');
    assert.ok(reason, 'the stop is named');
    assert.doesNotMatch(reason, /join refused|receipt|waiting for/i); // not a route or record refusal
    assert.equal(db.prepare('SELECT 1 FROM ats_responder_claim').get(), undefined); // nothing to redeem, so no "verified"
  });
});

test('a STOP under the account name still suppresses with an outside responder enrolled', () => {
  withOutsideResponder((db, current) => {
    const f = signedInboundFixture({event:{to:APP_NAME, body:'STOP'}});
    f.payload.message.record.to = p.lines[0];
    const delivery = appDelivery(new Date(f.nowMs).toISOString(), f.nowMs);
    withKeyring(f.keyring, () => db.transaction(() => acceptSignedInbound(db, current, {...f.payload, delivery} as never)).immediate());
    assert.deepEqual(db.prepare('SELECT owner FROM ats_owner WHERE location=? AND contact=?').all(p.locationId, 'person'),
      [{owner:'suppressed'}]);
  });
});

test('a late stop on an app line is recorded; a late question there is still refused', () => {
  for (const age of LATE) {
    for (const [stop, measured] of [[true, false], [false, false], [true, true], [false, true]]) {
      const {db, code, owners} = live();
      const at = Date.now() - age, sent = new Date(at).toISOString();
      const f = signedInboundFixture({measured, event:{to:APP_NAME, body:stop ? 'STOP' : 'question ' + code, dateAdded:sent},
        permission:{observedAtMs:at}, ownership:{observedAtMs:at}});
      f.payload.message.record.to = p.lines[0];
      f.payload.message.observedAtMs = f.payload.conversation.observedAtMs = at;
      const run = () => withKeyring(f.keyring, () => db.transaction(() =>
        acceptSignedInbound(db, p, {...f.payload, delivery:appDelivery(sent, at)} as never)).immediate());
      if (stop) assert.equal(run().decision, 'ignore');
      else assert.throws(run, /outside-live-window/);
      assert.deepEqual(owners(), stop ? [{owner:'suppressed'}] : []);
      db.close();
    }
  }
});

test('the measured app copy (Custom, no to, no from) is claimed, and its STOP suppresses', () => {
  const {c, run} = appText(undefined, true);
  const claimed = run();
  assert.equal(claimed.decision, 'claimed');
  assert.equal(claimed.campaignId, c.id);
  const stop = appText(() => 'STOP', true);
  assert.notEqual(stop.run().decision, 'claimed');
  assert.deepEqual(stop.db.prepare('SELECT owner FROM ats_owner WHERE location=? AND contact=?').all(p.locationId, 'person'),
    [{owner:'suppressed'}]);
});

test('the measured app copy finds no line when the location has two route numbers', () => {
  const two: Profile = {...p, lines:['+12025550123', '+12025550199']};
  const db = setup(new Database(':memory:'));
  let observed = Date.now();
  const resolve = (recordTo: string, ...routes: [string, string, string][]) => {
    reportRoutes(db, two, {pilot:two.pilotOnly, contactDigest:digest(JSON.stringify([])), observed:observed++,
      routes:routes.map(([campaignId, prefix, number]) => ({campaignId, prefix, number, revision:1, expires:Date.now() + 90000}))});
    return resolveSignedInboundRoute(db, two, {to:'', locationId:two.locationId, body:'hello WXYZ-A-6QX9T4K2MP'},
      appDelivery(new Date().toISOString(), Date.now()) as never, Date.now(), recordTo);
  };
  assert.equal(resolve(two.lines[0], ['one', 'WXYZ', two.lines[0]])?.number, two.lines[0]); // control
  assert.equal(resolve(two.lines[1], ['one', 'WXYZ', two.lines[0]]), null); // posted `to` is not the route number
  assert.equal(resolve(two.lines[0], ['one', 'WXYZ', two.lines[0]], ['two', 'QRST', two.lines[1]]), null);
});

test('a STOP in the measured app copy makes no outside hand-off', () => {
  withOutsideResponder((db, current) => {
    const f = signedInboundFixture({measured:true, event:{to:APP_NAME, body:'STOP'}});
    f.payload.message.record.to = p.lines[0];
    const delivery = appDelivery(new Date(f.nowMs).toISOString(), f.nowMs);
    const out = withKeyring(f.keyring, () => db.transaction(() => acceptSignedInbound(db, current, {...f.payload, delivery} as never)).immediate());
    assert.notEqual(out.decision, 'handoff');
    assert.notEqual(out.decision, 'claimed');
    assert.equal(db.prepare('SELECT 1 FROM ats_responder_claim').get(), undefined);
    assert.deepEqual(db.prepare('SELECT owner FROM ats_owner WHERE location=? AND contact=?').all(p.locationId, 'person'),
      [{owner:'suppressed'}]);
  });
});
