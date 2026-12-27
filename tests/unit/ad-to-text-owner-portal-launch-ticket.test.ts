import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

// Skill 87 Command Center owner signed-dashboard portal-start regression:
// an authenticated owner arriving without a launch ticket must still receive a
// real, stock-signed, one-time launch ticket inside the sealed authorize envelope.
const COMMAND = 'https://command.example';
const CENTRAL = 'https://central.example';
const OWNER_EMAIL = 'owner@portal-ticket.example.test';
const OWNER_CHAT = '7770001234';
const RELEASE = JSON.stringify({schema: 'ats.release.v1', channel: 'pilot', centralOrigin: CENTRAL, note: 'synthetic portal launch ticket release'});

const p: any = {
  enabled: true, pilotOnly: true, tenantId: 'tenant-portal-ticket', companyId: 'company-portal-ticket',
  workspaceId: 'workspace-portal-ticket', locationId: 'location-portal-ticket', installationId: 'inst-portal-ticket-realistic',
  companyName: 'Portal Ticket Co', locationName: 'Portal Ticket Co', ownerSubject: OWNER_EMAIL, ownerChatId: OWNER_CHAT,
  domain: 'ticket.example.test', lines: ['+15555550101'], calendars: [], guideBase: '',
  publicBase: 'https://visits.ticket.example.test/api/ad-to-text', commandOrigin: COMMAND, permissionRevision: 'perm-portal-ticket-1',
};
const SCOPE = {
  origin: COMMAND, installationId: p.installationId, tenantId: p.tenantId, companyId: p.companyId,
  locationId: p.locationId, workspaceId: p.workspaceId, permissionRevision: p.permissionRevision,
};
const OWNER_KEY = (() => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  return sha(JSON.stringify([SCOPE, p.ownerSubject, p.ownerChatId]));
})();
const OWNER_ACTOR = {subject: 'invited-owner:' + createHash('sha256').update(OWNER_CHAT).digest('hex'), email: null, sessionKind: 'owner'};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

process.env.AD_TO_TEXT_CENTRAL_ORIGIN = CENTRAL;
process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN = CENTRAL;
process.env.AD_TO_TEXT_RELEASE = RELEASE;
{
  const roles = ['PORTAL', 'WRITER', 'EVENT', 'HISTORY', 'VISIT', 'REVIEW', 'DISPATCH', 'LAUNCH'];
  const keys = Object.fromEntries(roles.map((r) => [r, createHash('sha256').update('portal-ticket-key:' + r).digest('hex')]));
  process.env.AD_TO_TEXT_SERVICE_KEYS = JSON.stringify([{scope: SCOPE, keys}]);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ats_campaign (
  id TEXT PRIMARY KEY, company TEXT NOT NULL, location TEXT NOT NULL, workspace TEXT NOT NULL,
  prefix TEXT NOT NULL, revision INTEGER NOT NULL, step INTEGER NOT NULL, answers TEXT NOT NULL,
  status TEXT NOT NULL, runId TEXT, live TEXT, updated INTEGER NOT NULL, UNIQUE(location,prefix)
);
CREATE TABLE IF NOT EXISTS ats_pair (
  company TEXT, owner TEXT, device TEXT, expires INTEGER, PRIMARY KEY(company,owner)
);
CREATE TABLE IF NOT EXISTS ats_launch (
  company TEXT, eventId TEXT, campaign TEXT, hash TEXT UNIQUE, expires INTEGER, used INTEGER, ack INTEGER,
  owner TEXT, nonce TEXT, device TEXT, redeemer TEXT, PRIMARY KEY(company,eventId)
);
CREATE TABLE IF NOT EXISTS ats_portal_grant (
  id TEXT PRIMARY KEY, release TEXT NOT NULL, expires INTEGER NOT NULL
);
`;

function wrapNodeSqlite(raw: any) {
  return {
    exec: (sql: string) => raw.exec(sql),
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...args: any[]) => {
          const r = stmt.run(...args);
          return {changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid ?? 0)};
        },
        get: (...args: any[]) => stmt.get(...args),
        all: (...args: any[]) => stmt.all(...args),
      };
    },
    close: () => raw.close(),
  };
}

async function openDb() {
  try {
    const name = 'better-sqlite3';
    const mod: any = await import(name);
    const Database = mod.default ?? mod;
    const db = new Database(':memory:');
    db.exec(SCHEMA);
    return db;
  } catch (betterErr) {
    try {
      const name = 'node:sqlite';
      const {DatabaseSync} = await import(name);
      const db = wrapNodeSqlite(new DatabaseSync(':memory:'));
      db.exec(SCHEMA);
      return db;
    } catch {
      throw betterErr;
    }
  }
}

async function withDb(run: (db: any) => Promise<void>) {
  const db = await openDb();
  try {
    await run(db);
  } finally {
    try { db.close?.(); } catch { /* ignore cleanup errors */ }
  }
}

const row = (db: any, sql: string, ...args: any[]) => db.prepare(sql).get(...args);
const rows = (db: any, sql: string, ...args: any[]) => db.prepare(sql).all(...args);
const count = (db: any, table: string, where = '', ...args: any[]) =>
  Number(row(db, `SELECT COUNT(*) AS n FROM ${table}${where ? ' ' + where : ''}`, ...args).n);

const campaignId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function seedCampaign(db: any, id: string, opts: {company?: string; location?: string; workspace?: string; status?: string; step?: number; prefix?: string; updated?: number} = {}) {
  db.prepare(
    'INSERT INTO ats_campaign (id,company,location,workspace,prefix,revision,step,answers,status,runId,live,updated) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?)'
  ).run(
    id, opts.company ?? p.companyId, opts.location ?? p.locationId, opts.workspace ?? p.workspaceId,
    opts.prefix ?? ('prefix-' + id.slice(-12)), 1, opts.step ?? 0, JSON.stringify({}), opts.status ?? 'Published', opts.updated ?? Date.now()
  );
  return id;
}

function throwsStatus(fn: () => unknown, status: number) {
  assert.throws(fn, (err: any) => {
    assert.equal(err?.status, status);
    return true;
  });
}

async function rejectsStatus(promise: Promise<unknown>, status: number) {
  await assert.rejects(promise, (err: any) => {
    assert.equal(err?.status, status);
    return true;
  });
}

function ticketFromUrl(url: string) {
  const hash = new URL(url).hash;
  assert.ok(hash.startsWith('#'), 'expected a ticket fragment in the stock launch URL');
  const ticket = new URLSearchParams(hash.slice(1)).get('ticket');
  assert.ok(ticket, 'expected a stock launch ticket in the URL fragment');
  return ticket;
}

let portal: any;
let launchMod: any;
const captures: {url: string; raw: string; body: any; headers: any}[] = [];
const realFetch = globalThis.fetch;

test.before(async () => {
  portal = await import('../../src/lib/ad-to-text/portal');
  launchMod = await import('../../src/lib/ad-to-text/launch');
});

test.beforeEach(() => {
  captures.length = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    const raw = typeof init?.body === 'string' ? init.body : String(init?.body ?? '');
    captures.push({url: String(url), raw, body: JSON.parse(raw), headers: init?.headers});
    return new Response(JSON.stringify({code: 'a'.repeat(64)}), {status: 200, headers: {'content-type': 'application/json'}});
  }) as any;
});

test.after(() => {
  globalThis.fetch = realFetch;
});

async function ownerPortalStart(db: any, body: Record<string, unknown>, actor: any = OWNER_ACTOR) {
  const before = captures.length;
  const out = await portal.start(db, p, body, actor);
  assert.equal(captures.length, before + 1, 'portal.start must send exactly one authorize envelope');
  const call = captures[before];
  assert.equal(call.url, CENTRAL + '/api/authorize');
  return {out, call, body: call.body};
}

test('owner signed-dashboard start with explicit campaign mints a stock one-time launch ticket with same-handoff exchange and ack', async () => {
  await withDb(async (db) => {
    const {launch, launchTicket} = launchMod;
    const cid = campaignId(1);
    seedCampaign(db, cid, {status: 'Published', step: 3});

    const {out, body} = await ownerPortalStart(db, {campaignId: cid});
    assert.deepEqual(Object.keys(out).sort(), ['code', 'endpoint']);
    assert.equal(out.endpoint, CENTRAL + '/api/enter');
    assert.equal(out.code, 'a'.repeat(64));
    assert.equal(body.campaignId, cid);
    assert.equal(typeof body.ticket, 'string');
    assert.ok(body.ticket.length > 0, 'owner must receive a non-empty launch ticket');
    assert.ok(!JSON.stringify(out).includes(body.ticket), 'raw ticket must not leak in the portal-start response');
    assert.equal(body.ownerLaunchAssertion?.sessionKind, 'owner');

    const ticket = body.ticket;
    assert.deepEqual(launchTicket(db, p, ticket), {campaignId: cid, paired: false, used: false});
    const launchRow = row(db, 'SELECT * FROM ats_launch WHERE hash=?', sha(ticket));
    assert.ok(launchRow, 'minted ticket must have a stock ats_launch row');
    assert.equal(launchRow.campaign, cid);
    assert.equal(launchRow.device, '');
    assert.equal(launchRow.used, null);
    assert.equal(launchRow.ack, null);

    const device = 'browser-device-1';
    const exchange = launch(db, p, 'exchange', {ticket, device, exchangeId: 'exchange-1'}, COMMAND);
    assert.equal(exchange.campaignId, cid);
    assert.equal(typeof exchange.receipt, 'string');
    assert.ok(exchange.receipt.length > 0);
    throwsStatus(() => launch(db, p, 'exchange', {ticket, device, exchangeId: 'exchange-2'}, COMMAND), 410);

    assert.deepEqual(launch(db, p, 'ack', {campaignId: cid, step: 3, receipt: exchange.receipt}, COMMAND), {ok: true});
    const acked = row(db, 'SELECT * FROM ats_launch WHERE hash=?', sha(ticket));
    assert.notEqual(acked.used, null);
    assert.notEqual(acked.ack, null);

    // A known-event stock launch row proves the same-handoff exchange+ack reaches opened=true.
    const eventId = 'stock-opened-' + campaignId(2);
    const stock = launch(db, p, 'launch', {eventId, campaignId: cid, chatId: p.ownerChatId, private: true}, COMMAND);
    assert.equal(stock.paired, false);
    const stockTicket = ticketFromUrl(stock.url);
    const stockExchange = launch(db, p, 'exchange', {ticket: stockTicket, device: 'browser-device-2', exchangeId: 'exchange-stock'}, COMMAND);
    assert.deepEqual(launch(db, p, 'ack', {campaignId: cid, step: 3, receipt: stockExchange.receipt}, COMMAND), {ok: true});
    const opened = launch(db, p, 'opened', {eventId, chatId: p.ownerChatId, private: true}, COMMAND);
    assert.equal(opened.campaignId, cid);
    assert.equal(opened.opened, true);
    assert.equal(opened.expired, false);
  });
});

test('owner start with no ticket selects the sole available scoped campaign and ignores other scopes and Archived', async () => {
  await withDb(async (db) => {
    const {launchTicket} = launchMod;
    const target = campaignId(10);
    seedCampaign(db, target, {status: 'Published', step: 2});
    seedCampaign(db, campaignId(11), {company: 'other-company', status: 'Published'});
    seedCampaign(db, campaignId(12), {location: 'other-location', status: 'Published'});
    seedCampaign(db, campaignId(13), {workspace: 'other-workspace', status: 'Published'});
    seedCampaign(db, campaignId(14), {status: 'Archived'});

    const {out, body} = await ownerPortalStart(db, {});
    assert.equal(out.endpoint, CENTRAL + '/api/enter');
    assert.equal(body.campaignId, target);
    assert.ok(typeof body.ticket === 'string' && body.ticket.length > 0);
    assert.deepEqual(launchTicket(db, p, body.ticket), {campaignId: target, paired: false, used: false});
  });
});

test('owner start selects nothing and creates no draft when zero campaigns are available', async () => {
  for (const seed of [undefined, 'Archived'] as const) {
    await withDb(async (db) => {
      if (seed) seedCampaign(db, campaignId(20), {status: seed});
      seedCampaign(db, campaignId(21), {company: 'other-company', status: 'Published'});
      const campaignCount = count(db, 'ats_campaign');
      const launchCount = count(db, 'ats_launch');

      const {out, body} = await ownerPortalStart(db, {});
      assert.equal(out.endpoint, CENTRAL + '/api/enter');
      assert.equal(body.campaignId, '');
      assert.equal(body.ticket, '');
      assert.equal(count(db, 'ats_campaign'), campaignCount, 'portal.start must not create a draft');
      assert.equal(count(db, 'ats_launch'), launchCount, 'portal.start must not mint a row for no campaign');
    });
  }
});

test('owner start refuses to guess and creates no draft when multiple campaigns are available', async () => {
  await withDb(async (db) => {
    seedCampaign(db, campaignId(30), {status: 'Published'});
    seedCampaign(db, campaignId(31), {status: 'Draft'});
    seedCampaign(db, campaignId(32), {status: 'Archived'});
    seedCampaign(db, campaignId(33), {company: 'other-company', status: 'Published'});
    const campaignCount = count(db, 'ats_campaign');

    const {out, body} = await ownerPortalStart(db, {});
    assert.equal(out.endpoint, CENTRAL + '/api/enter');
    assert.equal(body.campaignId, '');
    assert.equal(body.ticket, '');
    assert.equal(count(db, 'ats_campaign'), campaignCount, 'portal.start must not create a draft');
    assert.equal(count(db, 'ats_launch'), 0, 'portal.start must not mint a row when selection is ambiguous');
  });
});

test('incoming valid ticket is preserved; mismatched campaignId is 400 and used ticket is 410', async () => {
  await withDb(async (db) => {
    const {launch} = launchMod;
    const cid = campaignId(40);
    const other = campaignId(41);
    seedCampaign(db, cid, {status: 'Published', step: 1});
    seedCampaign(db, other, {status: 'Published', step: 1});

    const eventId = 'incoming-' + campaignId(42);
    const stock = launch(db, p, 'launch', {eventId, campaignId: cid, chatId: p.ownerChatId, private: true}, COMMAND);
    const ticket = ticketFromUrl(stock.url);
    const launchCount = count(db, 'ats_launch');

    const {out, body} = await ownerPortalStart(db, {campaignId: cid, ticket});
    assert.equal(out.endpoint, CENTRAL + '/api/enter');
    assert.equal(body.campaignId, cid);
    assert.equal(body.ticket, ticket);
    assert.equal(count(db, 'ats_launch'), launchCount, 'incoming ticket must not be minted again');

    let before = captures.length;
    await rejectsStatus(portal.start(db, p, {campaignId: other, ticket}, OWNER_ACTOR), 400);
    assert.equal(captures.length, before, 'mismatched campaignId is rejected before authorize');

    const exchange = launch(db, p, 'exchange', {ticket, device: 'incoming-device', exchangeId: 'incoming-exchange'}, COMMAND);
    assert.equal(exchange.campaignId, cid);
    before = captures.length;
    await rejectsStatus(portal.start(db, p, {campaignId: cid, ticket}, OWNER_ACTOR), 410);
    assert.equal(captures.length, before, 'used incoming ticket is rejected before authorize');
  });
});

test('Access-only actors never auto-select or mint; signed non-owner session kinds are refused 403', async () => {
  await withDb(async (db) => {
    const cid = campaignId(50);
    seedCampaign(db, cid, {status: 'Published'});

    for (const sessionKind of [null, undefined]) {
      const actor = {subject: 'access-sub', email: OWNER_EMAIL, sessionKind};
      const empty = await ownerPortalStart(db, {}, actor);
      assert.equal(empty.out.endpoint, CENTRAL + '/api/enter');
      assert.equal(empty.body.campaignId, '');
      assert.equal(empty.body.ticket, '');
      assert.equal(empty.body.ownerLaunchAssertion?.sessionKind, 'access-only');

      const explicit = await ownerPortalStart(db, {campaignId: cid}, actor);
      assert.equal(explicit.body.campaignId, cid);
      assert.equal(explicit.body.ticket, '');
      assert.equal(explicit.body.ownerLaunchAssertion?.sessionKind, 'access-only');
    }
    assert.equal(count(db, 'ats_launch'), 0, 'Access-only actors must never mint launch tickets');

    for (const sessionKind of ['interview', 'legacy']) {
      for (const payload of [{}, {campaignId: cid}]) {
        const before = captures.length;
        await rejectsStatus(portal.start(db, p, payload, {subject: 'non-owner-' + sessionKind, email: null, sessionKind}), 403);
        assert.equal(captures.length, before, 'non-owner session must be rejected before authorize');
      }
    }
    assert.equal(count(db, 'ats_launch'), 0, 'refused sessions must never mint launch tickets');
  });
});

test('paired device binding is preserved for minted tickets while stock launch fallback still hides the ticket', async () => {
  await withDb(async (db) => {
    const {launch, launchTicket} = launchMod;
    const cid = campaignId(60);
    seedCampaign(db, cid, {status: 'Published', step: 1});
    const pairedDevice = 'paired-device-abc';
    assert.deepEqual(launch(db, p, 'pair', {device: pairedDevice, enabled: true}, COMMAND), {ok: true});
    const pairRow = row(db, 'SELECT device FROM ats_pair WHERE company=? AND owner=?', p.companyId, OWNER_KEY);
    assert.equal(pairRow?.device, sha(pairedDevice));

    const {body} = await ownerPortalStart(db, {campaignId: cid});
    const ticket = body.ticket;
    assert.equal(typeof ticket, 'string');
    assert.ok(ticket.length > 0, 'paired owner still receives a device-bound launch ticket');
    assert.deepEqual(launchTicket(db, p, ticket), {campaignId: cid, paired: true, used: false});
    const launchRow = row(db, 'SELECT * FROM ats_launch WHERE hash=?', sha(ticket));
    assert.equal(launchRow?.device, sha(pairedDevice), 'minted ticket row must carry the paired device hash');

    throwsStatus(() => launch(db, p, 'exchange', {ticket, device: 'wrong-device', exchangeId: 'exchange-wrong'}, COMMAND), 410);
    const exchange = launch(db, p, 'exchange', {ticket, device: pairedDevice, exchangeId: 'exchange-paired'}, COMMAND);
    assert.throws(() => launch(db, p, 'exchange', {ticket, device: 'wrong-device', exchangeId: 'after-redemption'}, COMMAND),
      /already used/);
    assert.equal(exchange.campaignId, cid);
    assert.equal(typeof exchange.receipt, 'string');

    const stock = launch(db, p, 'launch', {eventId: 'paired-stock-' + campaignId(61), campaignId: cid, chatId: p.ownerChatId, private: true}, COMMAND);
    assert.equal(stock.paired, true);
    assert.equal(stock.url, COMMAND + '/ad-to-text?campaignId=' + encodeURIComponent(cid));
    assert.ok(!stock.url.includes('#ticket'), 'stock paired launch URL must still fall back without #ticket');
  });
});

test('owner start creates fresh server-generated event rows and tickets, ignoring a client eventId field', async () => {
  await withDb(async (db) => {
    const {launchTicket} = launchMod;
    const cid = campaignId(70);
    seedCampaign(db, cid, {status: 'Published'});
    const requestBody = {campaignId: cid, eventId: 'client'};

    const first = await ownerPortalStart(db, requestBody);
    const second = await ownerPortalStart(db, requestBody);
    assert.equal(first.out.endpoint, CENTRAL + '/api/enter');
    assert.equal(second.out.endpoint, CENTRAL + '/api/enter');
    assert.equal(first.body.campaignId, cid);
    assert.equal(second.body.campaignId, cid);

    const firstTicket = first.body.ticket;
    const secondTicket = second.body.ticket;
    assert.equal(typeof firstTicket, 'string');
    assert.equal(typeof secondTicket, 'string');
    assert.ok(firstTicket.length > 0 && secondTicket.length > 0);
    assert.notEqual(firstTicket, secondTicket, 'each owner portal-start call needs a fresh ticket');
    assert.equal(launchTicket(db, p, firstTicket).used, false);
    assert.equal(launchTicket(db, p, secondTicket).used, false);

    const launchRows = rows(db, 'SELECT * FROM ats_launch WHERE company=? AND campaign=?', p.companyId, cid);
    assert.equal(launchRows.length, 2, 'each owner portal-start call needs a fresh launch row');
    assert.deepEqual(new Set(launchRows.map((r: any) => r.hash)), new Set([sha(firstTicket), sha(secondTicket)]));
    assert.equal(new Set(launchRows.map((r: any) => r.eventId)).size, 2);

    const clientEventHashes = ['ceo', 'dispatch', 'launch', 'portal'].map((label) =>
      sha(JSON.stringify([OWNER_KEY, label, 'client']))
    );
    for (const launchRow of launchRows) {
      assert.ok(!clientEventHashes.includes(launchRow.eventId), 'client eventId must not drive the launch event row');
      assert.equal(launchRow.used, null);
      assert.equal(launchRow.ack, null);
    }
  });
});

test('failed authorization removes only the new outstanding ticket, preserving the caller’s existing link', async () => {
  await withDb(async (db) => {
    const {launch, launchTicket} = launchMod;
    const cid = seedCampaign(db, campaignId(80), {status: 'Draft'});
    const existing = ticketFromUrl(launch(db, p, 'launch', {
      eventId: 'existing-link', campaignId: cid, chatId: p.ownerChatId, private: true,
    }, COMMAND).url);
    globalThis.fetch = async () => new Response(null, {status: 503});
    await rejectsStatus(portal.start(db, p, {}, OWNER_ACTOR), 503);
    await rejectsStatus(portal.start(db, p, {ticket: existing}, OWNER_ACTOR), 503);
    assert.equal(count(db, 'ats_portal_grant'), 0);
    assert.equal(count(db, 'ats_launch'), 1);
    assert.equal(launchTicket(db, p, existing).used, false);
  });
});

test('renderPage projects quoteRights so published quotes carry owner permission', async () => {
  const job = (extra: Record<string, string> = {}) => ({
    command: 'install', adoptionOnly: false, runId: campaignId(90),
    visitScope: 'a'.repeat(48), prefix: 'ABCD', number: p.lines[0],
    publicBase: p.publicBase, revision: 1, companyName: p.companyName,
    answers: {
      style: '8', founder: 'Jordan Smith', offer: 'Review', draft: 'Can we talk?', facts: 'One',
      quote: 'Clear quote', attribution: 'Approved client', domain: p.domain, path: '/review', ...extra,
    },
  });
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: any, init: any) => {
      const raw = typeof init?.body === 'string' ? init.body : String(init?.body ?? '');
      captures.push({url: String(url), raw, body: JSON.parse(raw), headers: init?.headers});
      return new Response(JSON.stringify({fragment: '<section data-fixture="fragment"></section>'}),
        {status: 200, headers: {'content-type': 'application/json'}});
    }) as any;
    for (const [extra, expected] of [
      [{quoteRights: 'confirmed'}, 'confirmed'], [{}, ''], [{quoteRights: 'pending'}, 'pending'],
    ] as const) {
      captures.length = 0;
      const out = await portal.renderPage(p, job(extra), '');
      assert.deepEqual(out, {fragment: '<section data-fixture="fragment"></section>'});
      assert.equal(captures.length, 1);
      assert.equal(captures[0].url, CENTRAL + '/api/render');
      assert.equal(captures[0].body.job.answers.quoteRights, expected);
      assert.equal(captures[0].body.job.answers.quote, 'Clear quote');
      assert.equal(captures[0].body.job.answers.attribution, 'Approved client');
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});
