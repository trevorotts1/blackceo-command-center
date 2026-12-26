import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign as cryptoSign} from 'node:crypto';
import {writeFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {create, setup, digest, type Profile, Issue} from '../../src/lib/ad-to-text/store';
import {lease, submit, progress} from '../../src/lib/ad-to-text/jobs';
import {deployment} from '../../src/lib/ad-to-text/deployment';
import {reportRoutes, requireRoute} from '../../src/lib/ad-to-text/receiver';
import {register} from '../../src/lib/ad-to-text/events';
import {smsMessageTypeId} from '../../src/lib/ad-to-text/sms-trigger';
import {acceptSignedInbound, classifySignedInboundBody, mergeInboundAuthority, resolveSignedInboundRoute, signedInboundServerTimePayload, SIGNED_INBOUND_ENVELOPE_SCHEMA} from '../../src/lib/ad-to-text/signed-inbound';
import {validateWorkflowRuntimeDraft} from '../../src/lib/ad-to-text/workflow-approval';
import {actions} from '../../src/lib/ad-to-text/service-actions';

// Same in-memory profile/campaign fixture shape as tests/unit/ad-to-text-control.test.ts.
const p: Profile = {enabled:true, permissionRevision:'first', pilotOnly:false, tenantId:'sample-tenant',
  commandOrigin:'https://private.example', companyId:'example', ownerSubject:'owner', ownerChatId:'private',
  workspaceId:'sales', locationId:'demo', installationId:'local', domain:'page.example',
  lines:['+12025550123'], calendars:[], companyName:'Example', locationName:'Demo', guideBase:'',
  publicBase:'https://visits.example/api/ad-to-text'};
const approvals = {plan:true, nativeTranslation:true, crmWrites:true, publish:true, paidGeneration:false};

function fixture() {
  const db = setup(new Database(':memory:'));
  const c = create(db, p, {offer:'Consultation', audience:'Local owners', goal:'guide', price:'100',
    facts:'One session', nextStep:'Read the details', destination:'https://offer.example/', owner:'Sales',
    backupOwner:'Support', draft:'Can I learn more?', voice:'Warm', reply:'How can I help?',
    objection:'Listen', style:'2', founder:'Sample', timeZone:'UTC'});
  return {db, c, request:{revision:c.revision, approvals, capCents:0}};
}

function publish(db: ReturnType<typeof setup>) {
  const {job, fence} = lease(db, p);
  const refs = {runId:job.runId, fence};
  db.prepare('DELETE FROM ats_routes').run();
  assert.throws(() => requireRoute(db, p, job));
  reportRoutes(db, p, {pilot:p.pilotOnly, contactDigest:digest(JSON.stringify([...(p.pilotContactIds || [])].sort())),
    observed:Date.now(), routes:[{campaignId:job.campaignId, prefix:job.prefix, number:job.number,
      revision:job.revision, expires:Date.now() + 90000}]});
  assert.throws(() => requireRoute(db, p, {...job, revision:job.revision + 1}));
  const bindings = {funnelId:'funnel', funnelFolderId:'folder', stepId:'step', pageId:'page', workflowId:'workflow',
    agentId:'agent', workflowDigest:'workflow-digest', pageContentDigest:'page-digest', skill44Receipt:'receipt',
    url:'https://' + p.domain + job.answers.path};
  const prepare = job.command === 'install' ? 'deployment-prepare' : 'deployment-resume-ready';
  for (const operation of [prepare, 'deployment-open']) {
    deployment(db, p, {...refs, operation, mode:'mutate', key:operation, bindings});
  }
  progress(db, p, {...refs, eventId:'publish', bindings:{...bindings, published:true}, final:'Published'});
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
  const raw = Buffer.from(JSON.stringify(event));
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

test('edge6 keeps exactly 7 service roles and 21 destinations; no signed-inbound action or path', () => {
  assert.equal(Object.entries(actions).filter(([, list]) => list.length > 0).length, 7);
  assert.equal(Object.values(actions).reduce((n, list) => n + list.length, 0), 21);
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
