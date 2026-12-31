import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import {writeFileSync} from 'node:fs';

const HOST = 'cc-owner-provenance.test';
const COMMAND = 'https://command.example';
const CENTRAL = 'https://central.example';
const OWNER_EMAIL = 'owner@pilot.example.test';
const OWNER_CHAT = '7770001234';
const OWNER_HASH = createHash('sha256').update(OWNER_EMAIL).digest('hex');
const EXPECTED_SUBJECT = 'invited-owner:' + createHash('sha256').update(OWNER_CHAT).digest('hex');
const OWNER_ACTOR = createHash('sha256').update('ats.owner-actor.v1\n' + EXPECTED_SUBJECT).digest('hex');
const RELEASE = JSON.stringify({schema: 'ats.release.v1', channel: 'pilot', centralOrigin: CENTRAL, note: 'synthetic owner-provenance release'});
const p: any = {enabled: true, pilotOnly: true, tenantId: 'tenant-owner-provenance', companyId: 'company-owner-provenance', workspaceId: 'workspace-owner-provenance', locationId: 'location-owner-provenance', installationId: 'inst-owner-provenance-realistic', companyName: 'Prov Co', locationName: 'Prov Co', ownerSubject: OWNER_EMAIL, ownerChatId: OWNER_CHAT, domain: 'prov.example.test', lines: ['+15555550101'], calendars: [], guideBase: '', publicBase: 'https://visits.prov.example.test/api/ad-to-text', commandOrigin: COMMAND, permissionRevision: 'perm-owner-provenance-1'};
const SCOPE = {origin: COMMAND, installationId: p.installationId, tenantId: p.tenantId, companyId: p.companyId, locationId: p.locationId, workspaceId: p.workspaceId, permissionRevision: p.permissionRevision};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('CC portal-start signs a v1 owner-launch assertion into the authorize envelope with the authenticated owner actor', async () => {
  process.env.AD_TO_TEXT_CENTRAL_ORIGIN = CENTRAL;
  process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN = CENTRAL;
  process.env.AD_TO_TEXT_RELEASE = RELEASE;
  const roles = ['PORTAL', 'WRITER', 'EVENT', 'HISTORY', 'VISIT', 'REVIEW', 'DISPATCH', 'LAUNCH'];
  const keys = Object.fromEntries(roles.map((r, i) => [r, createHash('sha256').update('key:' + r).digest('hex')]));
  process.env.AD_TO_TEXT_SERVICE_KEYS = JSON.stringify([{scope: SCOPE, keys}]);
  const portal: any = await import('../../src/lib/ad-to-text/portal');
  const realFetch = globalThis.fetch; let captured: any = null;
  globalThis.fetch = (async (url: any, init: any) => { captured = {url: String(url), init}; return new Response(JSON.stringify({code: 'a'.repeat(64)}), {status: 200, headers: {'content-type': 'application/json'}}); }) as any;
  const db: any = {exec(){}, prepare(){return {run(){return {changes: 1}}, get(){return undefined}}}};
  try {
    const actor = {subject: EXPECTED_SUBJECT, email: null, sessionKind: 'owner'};
    assert.equal(actor.subject, EXPECTED_SUBJECT);
    assert.equal(OWNER_HASH, sha(OWNER_EMAIL), 'registration owner_hash is sha256(profile.ownerSubject)');
    const out = await portal.start(db, p, {}, actor);
    assert.equal(out.endpoint, CENTRAL + '/api/enter');
    assert.ok(captured && captured.url === CENTRAL + '/api/authorize');
    const body = JSON.parse(captured.init.body);
    assert.equal(body.owner, OWNER_HASH);
    assert.equal(body.release, sha(RELEASE));
    const a = body.ownerLaunchAssertion;
    assert.equal(a.schema, 'ats.owner-launch-assertion.v1'); assert.equal(a.version, 1);
    assert.equal(a.ownerActorSha256, OWNER_ACTOR); assert.notEqual(a.ownerActorSha256, OWNER_HASH); assert.notEqual(a.ownerActorSha256, OWNER_CHAT);
    assert.equal(a.sessionKind, 'owner'); assert.equal(a.ownerSubject, OWNER_HASH);
    assert.equal(a.grantSha256, sha(body.grant)); assert.equal(a.installationId, p.installationId);
    assert.equal(a.activeReleaseDigest, sha(RELEASE));
    assert.equal(a.installationEpoch, undefined, 'central adds authoritative epoch after authorize validation');
    assert.ok(Date.parse(a.issuedAt) <= Date.now() && Date.parse(a.expiresAt) > Date.now());
    const hmac = createHmac('sha256', keys.PORTAL).update('ats.authorize.v1\n' + captured.init.body).digest('hex');
    assert.equal(captured.init.headers['x-ats-signature'], hmac);
    if (process.env.OWNER_PROVENANCE_CC_BODY_OUT) writeFileSync(process.env.OWNER_PROVENANCE_CC_BODY_OUT, captured.init.body);
  } finally { globalThis.fetch = realFetch; }
});

test('CC portal-start gives an approved Access-only actor sessionKind access-only and hashes the verified email', async () => {
  process.env.AD_TO_TEXT_CENTRAL_ORIGIN = CENTRAL; process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN = CENTRAL; process.env.AD_TO_TEXT_RELEASE = RELEASE;
  const roles = ['PORTAL', 'WRITER', 'EVENT', 'HISTORY', 'VISIT', 'REVIEW', 'DISPATCH', 'LAUNCH'];
  const keys = Object.fromEntries(roles.map((r) => [r, createHash('sha256').update('key:' + r).digest('hex')]));
  process.env.AD_TO_TEXT_SERVICE_KEYS = JSON.stringify([{scope: SCOPE, keys}]);
  const portal: any = await import('../../src/lib/ad-to-text/portal');
  const realFetch = globalThis.fetch; let captured: any = null;
  globalThis.fetch = (async (url: any, init: any) => { captured = {init}; return new Response(JSON.stringify({code: 'a'.repeat(64)}), {status: 200, headers: {'content-type': 'application/json'}}); }) as any;
  const db: any = {exec(){}, prepare(){return {run(){return {changes: 1}}, get(){return undefined}}}};
  try {
    await portal.start(db, p, {}, {subject: 'access-sub', email: OWNER_EMAIL, sessionKind: null});
    const a = JSON.parse(captured.init.body).ownerLaunchAssertion;
    assert.equal(a.sessionKind, 'access-only');
    assert.equal(a.ownerActorSha256, createHash('sha256').update('ats.owner-actor.v1\n' + OWNER_EMAIL).digest('hex'));
  } finally { globalThis.fetch = realFetch; }
});

test('portal grant outlives the 8-hour session by one minute and the assertion window is 8 hours', async () => {
  process.env.AD_TO_TEXT_CENTRAL_ORIGIN = CENTRAL;
  process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN = CENTRAL;
  process.env.AD_TO_TEXT_RELEASE = RELEASE;
  const roles = ['PORTAL', 'WRITER', 'EVENT', 'HISTORY', 'VISIT', 'REVIEW', 'DISPATCH', 'LAUNCH'];
  const keys = Object.fromEntries(roles.map((r) => [r, createHash('sha256').update('key:' + r).digest('hex')]));
  process.env.AD_TO_TEXT_SERVICE_KEYS = JSON.stringify([{scope: SCOPE, keys}]);
  const portal: any = await import('../../src/lib/ad-to-text/portal');
  const realFetch = globalThis.fetch; let captured: any = null; const grantRun: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => { captured = {init}; return new Response(JSON.stringify({code: 'a'.repeat(64)}), {status: 200, headers: {'content-type': 'application/json'}}); }) as any;
  const db: any = {exec(){}, prepare(sql: string){return {run(...args: any[]){if (String(sql).includes('INSERT INTO ats_portal_grant')) grantRun.push(args); return {changes: 1}}, get(){return undefined}}}};
  try {
    await portal.start(db, p, {}, {subject: EXPECTED_SUBJECT, email: null, sessionKind: 'owner'});
    const a = JSON.parse(captured.init.body).ownerLaunchAssertion;
    assert.equal(Date.parse(a.expiresAt) - Date.parse(a.issuedAt), 8 * 60 * 60000);
    assert.equal(portal.OWNER_LAUNCH_ASSERTION_TTL_MS, 8 * 60 * 60000);
    assert.equal(grantRun.length, 1);
    const grantDelta = grantRun[0][2] - Date.now();
    assert.ok(grantDelta > (8 * 60 + 0.5) * 60000 && grantDelta < (8 * 60 + 1.5) * 60000, 'grant expiry about 481 minutes out: ' + grantDelta);
  } finally { globalThis.fetch = realFetch; }
});