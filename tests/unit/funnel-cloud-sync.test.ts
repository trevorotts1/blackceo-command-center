/**
 * F119 — Command Center: keeping the board and the records in step.
 *
 * Runs on the Node built-in test runner under tsx (node:test + node:assert, no
 * vitest import). The app is always a stand-in fetch; the database is the
 * throwaway one from _isolated-db. No credential is read, no provider or
 * OpenClaw endpoint is called, and no browser opens.
 */
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.INTAKE_ADVANCE_GRACE_SECONDS = '0';
process.env.BACKLOG_REDISPATCH_SWEEP_ENABLED = '1';
process.env.CEO_DELEGATION_SWEEP_ENABLED = '1';
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
delete process.env.CC_OPERATOR_CHAT_ID;
delete process.env.OPENCLAW_OPERATOR_CHAT_ID;
delete process.env.OPENCLAW_OWNER_CHAT_ID;
delete process.env.DISABLE_FUNNEL_CLOUD_SYNC;
delete process.env.FUNNEL_BOARD_DISABLED;
delete process.env.WEBHOOK_SECRET;
delete process.env.MC_TENANT_REGISTRY_JSON;

import './_isolated-db'; // must stay the first import that can reach the database

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPublicKey, generateKeyPairSync, randomUUID, verify as cryptoVerify } from 'node:crypto';
import { getDb, queryAll, queryOne, run } from '../../src/lib/db';
import { listApprovalRequests } from '../../src/lib/approval-requests';
import { listAttention } from '../../src/lib/attention';
import { listFunnelCards } from '../../src/lib/funnel-board';
import { FUNNEL_ORIGIN_DOORS, getFunnelApproval } from '../../src/lib/funnel-runs';
import { MIRROR_LINK_LABEL } from '../../src/lib/funnel-approval-mirror';
import { canonicalJson } from '../../src/lib/funnel-studio-pair';
import {
  FUNNEL_CLOUD_SYNC_CRON,
  FUNNEL_CLOUD_SYNC_KILL_SWITCH,
  funnelCloudSyncPointId,
  syncFunnelCloudEvents,
} from '../../src/lib/jobs/funnel-cloud-sync';

getDb();

const APP = 'https://app.f119.test';
const BOX = 'https://cc.f119.test';
const BOX_ID = 'box_f119';
// The product compares expires_at with the real clock, so a fixed day would expire.
const T0 = Math.floor(Date.now() / 1000) * 1000;
const HOUR = 3_600_000;
const ALL_BOARDS = ['marketing', 'paid-advertisement', 'graphics', 'funnels', 'crm', 'general-task'];
const STAGE_STEP: Record<string, string> = {
  plan: 'campaign.start',
  ads: 'ads.draft',
  pictures: 'pictures.make',
  pages: 'page.assemble',
  'follow-up': 'follow_up.write',
};

function iso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function fixtureRoot(): string {
  return process.env.CC_TEST_FIXTURE_ROOT || path.dirname(process.env.DATABASE_PATH || process.cwd());
}

let keyFile: string | null = null;

/** One company with the department boards K01 looks for. */
function company(): string {
  const id = `co-${randomUUID()}`;
  const now = new Date().toISOString();
  run('INSERT INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [id, 'Fixture Co', id, now, now]);
  run('UPDATE workspaces SET slug = id WHERE company_id LIKE ?', ['co-%']);
  for (const slug of ALL_BOARDS) {
    run(
      'INSERT INTO workspaces (id, slug, name, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [`${id}-${slug}`, slug, slug === 'general-task' ? 'General Task' : slug, id, now, now],
    );
  }
  return id;
}

function pairBox(companyId: string, boxId = BOX_ID): string {
  if (keyFile) fs.rmSync(keyFile, { force: true });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const file = path.join(fixtureRoot(), `f119-box-${randomUUID()}.pem`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 });
  process.env.FUNNEL_STUDIO_PRIVATE_KEY_FILE = file;
  keyFile = file;
  run('DELETE FROM funnel_studio_pairing');
  run(
    `INSERT INTO funnel_studio_pairing
       (id, box_id, company_id, app_address, box_address, public_key, paired_at, created_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
    [boxId, companyId, APP, BOX, publicKeyPem, iso(T0)],
  );
  return publicKeyPem;
}

interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

function mockFetch(handler: (call: FetchCall) => Response | Promise<Response>): {
  calls: FetchCall[];
  restore: () => void;
} {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const raw = typeof init?.body === 'string' ? init.body : null;
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const call: FetchCall = { url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function answerFor(call: FetchCall, companyId: string, events: unknown[], nextAfter: string | null): Response {
  const body = call.body as Record<string, unknown>;
  return new Response(
    JSON.stringify({
      ok: true,
      call: 'read_events',
      request_key: body.request_key,
      door: body.door,
      company_id: companyId,
      events,
      next_after: nextAfter,
      keeper_running: true,
      notice: null,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function baseFor(companyId: string, runId: string, locationId: string, workspaceId = `${companyId}-marketing`) {
  return { client_id: companyId, run_id: runId, workspace_id: workspaceId, location_id: locationId };
}

function campaignRecord(companyId: string, runId: string, locationId: string, workspaceId = `${companyId}-marketing`) {
  return {
    schema_version: '1.0',
    client_id: companyId,
    workspace_id: workspaceId,
    location_id: locationId,
    run_id: runId,
    revision: 1,
    offer_revision: 1,
    build_state: 'draft',
    provider_delivery_state: 'absent',
    experiment_state: 'none',
    working_mode: 'do_it_for_me',
    offer_name: 'Fixture offer',
    goal: 'Fixture goal',
  };
}

function runEvent(base: Record<string, unknown>, campaign: Record<string, unknown>, ms = T0) {
  return {
    schema_version: '1.0',
    event_id: `run-${randomUUID()}`,
    event_type: 'run',
    occurred_at: iso(ms),
    ...base,
    body: { campaign },
    origin: { door: 'app' },
  };
}

function stepEvent(
  base: Record<string, unknown>,
  stage: string,
  stageState: string,
  extra: Record<string, unknown> = {},
  ms = T0,
) {
  return {
    schema_version: '1.0',
    event_id: randomUUID(),
    event_type: 'step',
    step: STAGE_STEP[stage],
    state: stageState === 'done' ? 'done' : 'now',
    line: `${stage} is ${stageState}`,
    stage,
    stage_state: stageState,
    occurred_at: iso(ms),
    origin: { door: 'app' },
    ...base,
    ...extra,
  };
}

function approvalFixture(
  companyId: string,
  approvalId: string,
  runId: string,
  locationId: string,
  patch: Record<string, unknown> = {},
) {
  return {
    approval_id: approvalId,
    company_id: companyId,
    location_id: locationId,
    run_id: runId,
    request: {
      kind: 'traffic_routing',
      action: 'traffic.route',
      object: { kind: 'campaign', id: runId, revision: 1 },
      plan: 'Send the campaign traffic to the new landing page.',
      audience: 'Solo owners who clicked the ad',
      amount: null,
      expires_at: iso(T0 + 24 * HOUR),
      undo: 'Put the campaign traffic back where it was.',
    },
    status: 'pending',
    decided_by: null,
    decided_at: null,
    decided_in: null,
    publish_detail: null,
    ...patch,
  };
}

function approvalEvent(base: Record<string, unknown>, approval: Record<string, unknown>, eventId: string, ms = T0) {
  return {
    schema_version: '1.0',
    event_id: eventId,
    event_type: 'approval',
    occurred_at: iso(ms),
    ...base,
    body: { approval },
    origin: { door: 'app' },
  };
}

function waitingOnApprovals(): Array<{ key: string; link: string }> {
  return listAttention({ tenantId: 'self', companyId: 'default', sharedHost: false }).items.filter(
    (item) => item.source === 'approval',
  );
}

function captureWarnings(): { lines: string[]; restore: () => void } {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '));
  };
  return {
    lines,
    restore: () => {
      console.warn = original;
    },
  };
}

function runTrace(companyId: string): string {
  const cards = 'SELECT id FROM tasks WHERE campaign_id IN (SELECT id FROM campaigns WHERE company_id = ?)';
  return JSON.stringify([
    queryAll('SELECT * FROM tasks WHERE campaign_id IN (SELECT id FROM campaigns WHERE company_id = ?) ORDER BY id', [companyId]),
    queryAll(`SELECT * FROM task_events WHERE task_id IN (${cards}) ORDER BY id`, [companyId]),
    queryAll(`SELECT * FROM task_activities WHERE task_id IN (${cards}) ORDER BY id`, [companyId]),
    queryAll('SELECT * FROM funnel_events WHERE company_id = ? ORDER BY seq', [companyId]),
    queryAll('SELECT * FROM funnel_runs WHERE company_id = ? ORDER BY campaign_run_id', [companyId]),
    queryAll(
      'SELECT * FROM events WHERE id = ? OR id LIKE ? OR (type = ? AND metadata LIKE ?) ORDER BY id',
      [funnelCloudSyncPointId(companyId), `funnel-board:${companyId}:%`, 'funnel_cloud_sync_refused', `%${companyId}%`],
    ),
  ]);
}

beforeEach(() => {
  run('DELETE FROM funnel_studio_pairing');
  run('DELETE FROM approval_requests');
  run('DELETE FROM funnel_approvals');
  if (keyFile) fs.rmSync(keyFile, { force: true });
  keyFile = null;
  delete process.env[FUNNEL_CLOUD_SYNC_KILL_SWITCH];
  delete process.env.FUNNEL_BOARD_DISABLED;
  delete process.env.OPENCLAW_GATEWAY_URL;
  delete process.env.OPENCLAW_GATEWAY_TOKEN;
});

after(() => {
  if (keyFile) fs.rmSync(keyFile, { force: true });
  const saved = process.env.FUNNEL_STUDIO_PRIVATE_KEY_FILE;
  if (saved) fs.rmSync(saved, { force: true });
});

// ---------------------------------------------------------------------------
// F119-A1 — campaign run in the app: one main card, at most five stage cards.
// ---------------------------------------------------------------------------

test('F119-A1 a campaign run in the app shows one main card and at most five stage cards, each "Run from: the app", none handed to an agent, and no work order', async () => {
  const co = company();
  const publicKeyPem = pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const campaign = campaignRecord(co, runId, loc);
  const events = [
    runEvent(base, campaign, T0),
    stepEvent(base, 'plan', 'working', {}, T0 + 1000),
    stepEvent(base, 'plan', 'done', { result_ref: 'https://example.com/plan' }, T0 + 2000),
    stepEvent(base, 'ads', 'working', {}, T0 + 3000),
    stepEvent(base, 'pictures', 'checking', {}, T0 + 4000),
    stepEvent(base, 'pages', 'done', { result_ref: 'https://example.com/page' }, T0 + 5000),
    stepEvent(base, 'follow-up', 'working', {}, T0 + 6000),
  ];
  const mock = mockFetch((call) => {
    assert.equal(call.url, `${APP}/api/v1/doors`);
    assert.equal(call.method, 'POST');
    return answerFor(call, co, events, String(events[events.length - 1].event_id));
  });
  try {
    const res = await syncFunnelCloudEvents({ trigger: 'board_open', nowMs: T0 + 7000 });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'synced');
    assert.equal(res.trigger, 'board_open');
    assert.equal(res.pulled, events.length);
    assert.equal(res.stored, events.length);
    assert.equal(res.moved, 6);
    assert.equal(res.point, events[events.length - 1].event_id);
    assert.equal(mock.calls.length, 1);
    const sent = mock.calls[0].body as Record<string, unknown>;
    assert.equal(sent.call, 'read_events');
    assert.equal(sent.door, 'schedule');
    assert.equal(sent.after, null);
    assert.equal(sent.run_id, null);
    assert.equal('company_id' in sent, false);

    // The campaign record is registered as for a box-run campaign.
    const runRow = queryOne<{ run_id: string; location_id: string; authority: string; workspace_id: string }>(
      'SELECT run_id, location_id, authority, workspace_id FROM funnel_runs WHERE company_id = ? AND run_id = ?',
      [co, runId],
    );
    assert.ok(runRow, 'the campaign record exists');
    assert.equal(runRow!.location_id, loc);
    assert.equal(runRow!.authority, 'cloud');
    assert.equal(runRow!.workspace_id, `${co}-marketing`);

    // The Activity list holds every event in the order pulled.
    const storedEvents = queryAll<{ event_id: string }>(
      'SELECT event_id FROM funnel_events WHERE company_id = ? AND run_id = ? ORDER BY seq',
      [co, runId],
    );
    assert.deepEqual(storedEvents.map((row) => row.event_id), events.map((event) => event.event_id));

    // One main card and at most five stage cards, each naming the app as door.
    const cards = listFunnelCards(runId, co);
    assert.equal(cards.length, 6);
    assert.ok(cards.length <= 1 + 5);
    assert.deepEqual(cards.map((card) => card.stage_slug), ['main', 'plan', 'ads', 'pictures', 'pages', 'follow-up']);
    assert.equal(cards[0].stage_slug, 'main');
    const stageCards = cards.filter((card) => card.stage_slug !== 'main');
    assert.ok(stageCards.length <= 5);
    for (const card of cards) {
      assert.equal(card.source, 'funnel-campaign');
      assert.match(String(card.description), /\nRun from: the app$/);
      assert.equal(card.assigned_agent_id, null);
      assert.equal(card.created_by_agent_id, null);
      assert.equal(card.requester_chat_id, null);
      assert.equal(card.requester_channel, null);
    }
    // No work order: the company's board holds only these campaign cards, none dispatched.
    const boardTasks = queryAll<{ campaign_id: string | null; assigned_agent_id: string | null }>(
      'SELECT campaign_id, assigned_agent_id FROM tasks WHERE workspace_id IN (SELECT id FROM workspaces WHERE company_id = ?)',
      [co],
    );
    assert.equal(boardTasks.length, cards.length);
    assert.ok(boardTasks.every((task) => task.campaign_id === `ufa-${runId}` && task.assigned_agent_id === null));
    assert.equal(
      queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type LIKE '%work_order%' AND metadata LIKE ?", [`%${co}%`])!.n,
      0,
    );

    // The stored point is the last event stored.
    const point = queryOne<{ metadata: string | null; type: string }>('SELECT metadata, type FROM events WHERE id = ?', [
      funnelCloudSyncPointId(co),
    ]);
    assert.ok(point);
    assert.equal(point!.type, 'funnel_cloud_sync_point');
    assert.equal((JSON.parse(point!.metadata!) as { event_id: string }).event_id, events[events.length - 1].event_id);

    // The request was signed with the paired box's private key.
    const headers = mock.calls[0].headers;
    const signature = Buffer.from(headers.get('x-ufa-door-signature') || '', 'base64url');
    assert.equal(signature.length, 64);
    assert.equal(headers.get('x-ufa-door-signature'), signature.toString('base64url'));
    assert.equal(headers.get('x-ufa-door-box'), BOX_ID);
    assert.equal(headers.get('x-ufa-door-time'), iso(T0 + 7000));
    assert.equal(
      cryptoVerify(
        null,
        Buffer.from(canonicalJson({ box_id: BOX_ID, timestamp: headers.get('x-ufa-door-time'), call: sent }), 'utf8'),
        createPublicKey(publicKeyPem),
        signature,
      ),
      true,
    );
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// F119-A2 — the same events pulled twice make and move nothing twice.
// ---------------------------------------------------------------------------

test('F119-A2 the same events pulled twice make and move nothing twice', async () => {
  const co = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const events = [
    runEvent(base, campaignRecord(co, runId, loc), T0),
    stepEvent(base, 'plan', 'working', {}, T0 + 1000),
    stepEvent(base, 'plan', 'done', { result_ref: 'https://example.com/plan' }, T0 + 2000),
    stepEvent(base, 'ads', 'working', {}, T0 + 3000),
  ];
  const mock = mockFetch((call) => answerFor(call, co, events, String(events[events.length - 1].event_id)));
  try {
    const first = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 4000 });
    assert.equal(first.ok, true);
    assert.equal(first.stored, events.length);
    assert.equal(first.replayed, 0);
    assert.equal(first.moved, 3);
    const before = runTrace(co);
    const cardsBefore = listFunnelCards(runId, co).map((card) => [card.id, card.status]);

    // The app hands back the same events again, as after a crash before the point was stored.
    const second = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 4000 });
    assert.equal(second.ok, true);
    assert.equal(second.pulled, events.length);
    assert.equal(second.stored, 0);
    assert.equal(second.replayed, events.length);
    assert.equal(second.moved, 0);
    assert.equal(second.point, events[events.length - 1].event_id);
    assert.equal(runTrace(co), before, 'no card, event or record is written twice');
    assert.deepEqual(listFunnelCards(runId, co).map((card) => [card.id, card.status]), cardsBefore);

    // A normal repeat with the stored point returns nothing and writes nothing.
    mock.calls.length = 0;
    const idleMock = mockFetch((call) => {
      const body = call.body as Record<string, unknown>;
      assert.equal(body.after, events[events.length - 1].event_id);
      return answerFor(call, co, [], body.after as string | null);
    });
    try {
      const third = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 5000 });
      assert.equal(third.ok, true);
      assert.equal(third.status, 'idle');
      assert.equal(third.pulled, 0);
      assert.equal(runTrace(co), before);
    } finally {
      idleMock.restore();
    }
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// F121-A1 — an app approval event pulled by the sync reaches the CC inbox.
// ---------------------------------------------------------------------------

test('F121-A1 an app approval event pulled by the sync makes one inbox row and one waiting-on-you row, and a replay makes nothing twice', async () => {
  const co = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const approvalId = `approval-${randomUUID()}`;
  const pending = approvalFixture(co, approvalId, runId, loc);
  const asked = approvalEvent(base, pending, `approval-asked-${randomUUID()}`, T0);
  const decided = approvalFixture(co, approvalId, runId, loc, {
    status: 'approved',
    decided_by: { kind: 'owner', id: 'owner_f121' },
    decided_at: iso(T0 + 1500),
    decided_in: 'app',
  });
  const answered = approvalEvent(base, decided, `approval-answered-${randomUUID()}`, T0 + 1500);
  let pulled = [asked];
  const mock = mockFetch((call) => answerFor(call, co, pulled, String(pulled[pulled.length - 1].event_id)));
  try {
    const first = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 1000 });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'synced');
    assert.equal(first.pulled, 1);
    assert.equal(first.stored, 1);
    assert.equal(first.point, asked.event_id);

    let inbox = listApprovalRequests('self', 'all', 100);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].request_id, approvalId);
    assert.equal(inbox[0].kind, 'traffic_routing');
    assert.equal(inbox[0].location_id, loc);
    assert.equal(inbox[0].status, 'pending');
    assert.match(inbox[0].summary, /Send the campaign traffic to the new landing page/);
    assert.ok(inbox[0].preview.links?.some((link) => link.label === MIRROR_LINK_LABEL));
    let waiting = waitingOnApprovals();
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0].key, `approval:${approvalId}`);
    assert.equal(waiting[0].link, `/approvals/${approvalId}`);
    assert.equal(getFunnelApproval({ companyId: co, locationId: loc }, approvalId)?.status, 'pending');

    // The same approval event pulled again is a replay: no second row in either list.
    const replay = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 2000 });
    assert.equal(replay.ok, true);
    assert.equal(replay.pulled, 1);
    assert.equal(replay.stored, 0);
    assert.equal(replay.replayed, 1);
    assert.equal(replay.point, asked.event_id);
    assert.equal(listApprovalRequests('self', 'all', 100).length, 1);
    assert.equal(waitingOnApprovals().length, 1);
    assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM approval_requests').get() as { n: number }).n, 1);
    assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM funnel_approvals').get() as { n: number }).n, 1);

    // The decision in the app arrives as the next approval event: one row flips, waiting clears.
    pulled = [answered];
    const third = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 2500 });
    assert.equal(third.ok, true);
    assert.equal(third.stored, 1);
    assert.equal(third.point, answered.event_id);
    inbox = listApprovalRequests('self', 'all', 100);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].status, 'approved');
    assert.equal(inbox[0].decided_by, 'owner_f121');
    assert.equal(getFunnelApproval({ companyId: co, locationId: loc }, approvalId)?.status, 'approved');
    waiting = waitingOnApprovals();
    assert.equal(waiting.length, 0);
  } finally {
    mock.restore();
  }
});

test('F121-A1 an approval event the mirror refuses is logged and the point does not move past it', async () => {
  const co = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const approvalId = `approval-${randomUUID()}`;
  const otherCompany = approvalFixture(co, approvalId, runId, loc, { company_id: `${co}-other` });
  const bad = approvalEvent(base, otherCompany, `approval-bad-${randomUUID()}`, T0);
  const mock = mockFetch((call) => answerFor(call, co, [bad], bad.event_id));
  const warns = captureWarnings();
  try {
    const res = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 1000 });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'refused');
    assert.equal(res.refusal?.event_id, bad.event_id);
    assert.equal(res.refusal?.reason, 'company_mismatch');
    assert.equal(res.point, null);
    assert.equal(listApprovalRequests('self', 'all', 100).length, 0);
    assert.equal(queryOne('SELECT id FROM events WHERE id = ?', [funnelCloudSyncPointId(co)]), undefined);
    assert.ok(warns.lines.some((line) => line.includes('[funnel-cloud-sync]') && line.includes(String(bad.event_id))));
  } finally {
    warns.restore();
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// F113-A1 — a finished stage's run file comes with its event, so the board and
// the app's strip say Done for the same event, and only when the file is there.
// ---------------------------------------------------------------------------

test("F113-A1 an app campaign's stage is Done when its run file came along, In Progress when it did not", async () => {
  const workspace = fs.mkdtempSync(path.join(fixtureRoot(), 'f113-'));
  const before = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = workspace;
  const co = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const folder = `runs/${co}/${runId}`;
  const refs = { plan: `${folder}/plan/page-plan.json`, ads: `${folder}/ads/missing.json`, pictures: `runs/another-co/${runId}/x.json` };
  const own = path.join(workspace, folder, 'follow-up/own.json');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, 'the box');
  const events = [
    runEvent(base, campaignRecord(co, runId, loc)),
    stepEvent(base, 'plan', 'done', { result_ref: refs.plan }),
    stepEvent(base, 'ads', 'done', { result_ref: refs.ads }),
    stepEvent(base, 'pictures', 'done', { result_ref: refs.pictures }),
    stepEvent(base, 'follow-up', 'done', { result_ref: `${folder}/follow-up/own.json` }),
  ];
  const b64 = (words: string) => Buffer.from(words).toString('base64');
  const mock = mockFetch(async (call) => {
    const answer = await answerFor(call, co, events, String(events[events.length - 1].event_id)).json();
    return Response.json({
      ...answer,
      result_files: { [refs.plan]: b64('{"plan":1}'), [refs.pictures]: b64('x'), [`${folder}/follow-up/own.json`]: b64('the app') },
    });
  });
  try {
    const res = await syncFunnelCloudEvents({ nowMs: T0 });
    assert.equal(res.status, 'synced');
    const status = new Map(listFunnelCards(runId, co).map((card) => [card.stage_slug, card.status]));
    assert.equal(status.get('plan'), 'done');
    assert.equal(fs.readFileSync(path.join(workspace, refs.plan), 'utf8'), '{"plan":1}');
    assert.equal(status.get('ads'), 'in_progress', 'a result that is not there is never Done');
    assert.equal(status.get('pictures'), 'in_progress', "a file outside the company's own run folder is not kept");
    assert.equal(fs.existsSync(path.join(workspace, refs.pictures)), false);
    assert.equal(status.get('follow-up'), 'done');
    assert.equal(fs.readFileSync(own, 'utf8'), 'the box', "the box's own file is never written over");
  } finally {
    mock.restore();
    if (before === undefined) delete process.env.WORKSPACE_BASE_PATH;
    else process.env.WORKSPACE_BASE_PATH = before;
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// F119-A3 — after an hour unreachable, the cards catch up in order.
// ---------------------------------------------------------------------------

test('F119-A3 after an hour unreachable, the cards catch up in order from the stored point', async () => {
  const co = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const firstEvents = [runEvent(base, campaignRecord(co, runId, loc), T0), stepEvent(base, 'plan', 'working', {}, T0 + 1000)];
  const firstMock = mockFetch((call) => answerFor(call, co, firstEvents, String(firstEvents[firstEvents.length - 1].event_id)));
  let firstPoint = '';
  try {
    const first = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 2000 });
    assert.equal(first.ok, true);
    firstPoint = first.point!;
    assert.equal(firstPoint, firstEvents[1].event_id);
  } finally {
    firstMock.restore();
  }

  // Unreachable for an hour: point and cards do not move.
  const offlineMock = mockFetch(() => {
    throw new TypeError('fetch failed');
  });
  try {
    for (const minutes of [30, 60]) {
      const late = await syncFunnelCloudEvents({ trigger: 'board_open', nowMs: T0 + minutes * 60_000 });
      assert.equal(late.ok, false);
      assert.equal(late.status, 'unreachable');
      assert.equal(late.after, firstPoint);
      assert.equal(late.point, firstPoint);
      assert.equal(late.pulled, 0);
    }
    assert.equal(listFunnelCards(runId, co).find((card) => card.stage_slug === 'plan')?.status, 'in_progress');
  } finally {
    offlineMock.restore();
  }

  // Back after an hour: events stored during the gap arrive in order, from the stored point.
  const catchUp = [
    stepEvent(base, 'plan', 'done', { result_ref: 'https://example.com/plan', line: 'plan finished' }, T0 + 20 * 60_000),
    stepEvent(base, 'ads', 'failed', { line: 'first try failed' }, T0 + 25 * 60_000),
    stepEvent(base, 'ads', 'working', { line: 'try again' }, T0 + 35 * 60_000),
    stepEvent(base, 'pages', 'working', { line: 'page started' }, T0 + 45 * 60_000),
  ];
  const lateMs = T0 + HOUR;
  const mock = mockFetch((call) => {
    const body = call.body as Record<string, unknown>;
    assert.equal(body.after, firstPoint);
    assert.equal(call.headers.get('x-ufa-door-time'), iso(lateMs));
    return answerFor(call, co, catchUp, String(catchUp[catchUp.length - 1].event_id));
  });
  try {
    const res = await syncFunnelCloudEvents({ trigger: 'campaign_view', nowMs: lateMs });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'synced');
    assert.equal(res.after, firstPoint);
    assert.equal(res.pulled, catchUp.length);
    assert.equal(res.stored, catchUp.length);
    assert.equal(res.moved, catchUp.length);
    assert.equal(res.point, catchUp[catchUp.length - 1].event_id);
    assert.equal(mock.calls.length, 1);

    const cards = listFunnelCards(runId, co);
    const plan = cards.find((card) => card.stage_slug === 'plan')!;
    const ads = cards.find((card) => card.stage_slug === 'ads')! as (typeof cards)[number] & { block_audience: string | null };
    const pages = cards.find((card) => card.stage_slug === 'pages')!;
    assert.equal(plan.status, 'done');
    // failed then working must end in progress with the block cleared; the other order would leave it blocked.
    assert.equal(ads.status, 'in_progress');
    assert.equal(ads.block_audience, null);
    assert.match(String(ads.description), /\ntry again\n/);
    assert.equal(pages.status, 'in_progress');
    assert.equal(cards.find((card) => card.stage_slug === 'main')!.status, 'in_progress');

    const pageEvents = queryAll<{ event_id: string }>(
      'SELECT event_id FROM funnel_events WHERE company_id = ? AND run_id = ? ORDER BY seq',
      [co, runId],
    ).map((row) => row.event_id);
    assert.deepEqual(pageEvents, [...firstEvents, ...catchUp].map((event) => event.event_id));

    const point = queryOne<{ metadata: string | null }>('SELECT metadata FROM events WHERE id = ?', [funnelCloudSyncPointId(co)]);
    assert.equal((JSON.parse(point!.metadata!) as { event_id: string }).event_id, catchUp[catchUp.length - 1].event_id);
  } finally {
    mock.restore();
  }
});

test('F119-A3 every card kind the app stores is taken, so the steps after it still reach the board', async () => {
  const co = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const base = baseFor(co, runId, `loc-${randomUUID()}`);
  const cardEvent = (kind: string, content: unknown, extra: Record<string, unknown> = {}) => ({
    schema_version: '1.0', event_id: `card-${randomUUID()}`, event_type: 'card', card_kind: kind, occurred_at: iso(T0),
    record: { kind: 'campaign', id: runId }, title: 'A card', state: 'done', pictures: [], content, next_actions: [],
    origin: { door: 'app' }, ...base, ...extra,
  });
  const period = { from: '2026-12-01', to: '2026-12-23' };
  const events = [
    runEvent(base, campaignRecord(co, runId, base.location_id)),
    cardEvent('picture', { media_ref: 'media-1', caption: 'A chair', width: 1080, height: 1080, bytes: 2048 }, {
      record: { kind: 'picture', id: 'media-1' }, pictures: [{ view: 'creative', file: 'pictures/chair.png' }],
    }),
    cardEvent('stopped', { stopped: ['Writing ad 2'], finished: ['Ad 1'], could_not_stop: [] }),
    cardEvent('links', { lines: [{ ad_set_id: 'set-1', audience_tag: 'solo', link: 'https://example.com/a' }] }),
    ...['block_map', 'history_list', 'versions_list', 'map', 'tile_data', 'tile_request', 'quiz_steps', 'design'].map(
      (kind) => cardEvent(kind, { period }),
    ),
    stepEvent(base, 'plan', 'done', { result_ref: 'https://example.com/plan', line: 'plan finished' }, T0 + 1000),
  ];
  const last = events[events.length - 1].event_id;
  const mock = mockFetch((call) => answerFor(call, co, events, last));
  try {
    const res = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 2000 });
    assert.equal(res.refusal, undefined);
    assert.equal(res.stored, events.length);
    assert.equal(res.point, last);
    assert.equal(listFunnelCards(runId, co).find((card) => card.stage_slug === 'plan')?.status, 'done');
  } finally {
    mock.restore();
  }

  // Still refused: a kind the contract does not name, and an app card whose content is not an object.
  for (const bad of [cardEvent('surprise', {}), cardEvent('picture', 'words')]) {
    const badMock = mockFetch((call) => answerFor(call, co, [bad], bad.event_id));
    try {
      const res = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 3000 });
      assert.equal(res.refusal?.event_id, bad.event_id);
      assert.equal(res.point, last);
    } finally {
      badMock.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// F119-A4 — with the OpenClaw gateway stopped the cards still move.
// ---------------------------------------------------------------------------

test('F119-A4 with the OpenClaw gateway stopped the cards still move', async () => {
  const co = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const events = [
    runEvent(base, campaignRecord(co, runId, loc), T0),
    stepEvent(base, 'plan', 'working', {}, T0 + 1000),
    stepEvent(base, 'plan', 'done', { result_ref: 'https://example.com/plan' }, T0 + 2000),
  ];
  process.env.OPENCLAW_GATEWAY_URL = 'ws://127.0.0.1:1';
  process.env.OPENCLAW_GATEWAY_TOKEN = 'unused-test-gateway-token';
  const mock = mockFetch((call) => {
    assert.equal(call.url, `${APP}/api/v1/doors`, 'the only outgoing call is the app door');
    assert.equal(call.url.includes('127.0.0.1'), false);
    return answerFor(call, co, events, String(events[events.length - 1].event_id));
  });
  try {
    const res = await syncFunnelCloudEvents({ nowMs: T0 + 3000 });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'synced');
    assert.equal(res.moved, 2);
    assert.equal(mock.calls.length, 1);
    const plan = listFunnelCards(runId, co).find((card) => card.stage_slug === 'plan');
    assert.ok(plan);
    assert.equal(plan!.status, 'done');
    assert.match(String(plan!.description), /\nRun from: the app$/);
  } finally {
    mock.restore();
    delete process.env.OPENCLAW_GATEWAY_URL;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
  }
});

// ---------------------------------------------------------------------------
// F119-A5 — an event for another company is refused and logged; the point holds.
// ---------------------------------------------------------------------------

test('F119-A5 an event for another company is refused and logged, and the point does not move past it', async () => {
  const co = company();
  const other = company();
  pairBox(co);
  const runId = `run-${randomUUID()}`;
  const loc = `loc-${randomUUID()}`;
  const base = baseFor(co, runId, loc);
  const good1 = stepEvent(base, 'plan', 'working', {}, T0 + 1000);
  const bad = stepEvent(
    baseFor(other, runId, `loc-${randomUUID()}`, `${other}-marketing`),
    'ads',
    'working',
    { event_id: `bad-${randomUUID()}`, line: 'from another company' },
    T0 + 2000,
  );
  const good2 = stepEvent(base, 'pages', 'working', {}, T0 + 3000);

  const mock = mockFetch((call) => {
    const body = call.body as Record<string, unknown>;
    const events = body.after === null ? [good1, bad, good2] : [bad, good2];
    return answerFor(call, co, events, String(good2.event_id));
  });
  const warns = captureWarnings();
  try {
    const res = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 4000 });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'refused');
    assert.equal(res.stored, 1);
    assert.equal(res.moved, 1);
    assert.equal(res.refusal?.event_id, bad.event_id);
    assert.equal(res.refusal?.reason, 'scope_mismatch');
    assert.equal(res.point, good1.event_id);

    // Good before it is stored; the other company's event and everything after it waits.
    const cards = listFunnelCards(runId, co);
    assert.deepEqual(cards.map((card) => card.stage_slug), ['main', 'plan']);
    const storedIds = queryAll<{ event_id: string }>(
      'SELECT event_id FROM funnel_events WHERE company_id = ? AND run_id = ? ORDER BY seq',
      [co, runId],
    ).map((row) => row.event_id);
    assert.deepEqual(storedIds, [good1.event_id]);
    assert.equal(
      queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM funnel_events WHERE event_id = ?', [bad.event_id])!.n,
      0,
    );
    assert.equal(
      queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM funnel_events WHERE event_id = ?', [good2.event_id])!.n,
      0,
    );

    // Refused and logged: a console warning and a durable row in the existing events table.
    assert.ok(warns.lines.some((line) => line.includes('[funnel-cloud-sync]') && line.includes(String(bad.event_id))));
    assert.ok(warns.lines.some((line) => line.includes('another company')));
    const refusals = queryAll<{ id: string; message: string; metadata: string }>(
      "SELECT id, message, metadata FROM events WHERE type = 'funnel_cloud_sync_refused' ORDER BY id",
    ).filter((row) => (JSON.parse(row.metadata) as { company_id?: string }).company_id === co);
    assert.equal(refusals.length, 1);
    assert.match(refusals[0].id, /funnel-cloud-sync:refused:/);
    assert.equal((JSON.parse(refusals[0].metadata) as { event_id: string }).event_id, bad.event_id);
    assert.match(refusals[0].message, /another company/);

    // The point did not move past the refused event: the next pull asks after good1 and refuses it again.
    const point = queryOne<{ metadata: string | null }>('SELECT metadata FROM events WHERE id = ?', [
      funnelCloudSyncPointId(co),
    ]);
    assert.equal((JSON.parse(point!.metadata!) as { event_id: string }).event_id, good1.event_id);
    const second = await syncFunnelCloudEvents({ trigger: 'campaign_view', nowMs: T0 + 5000 });
    assert.equal(second.ok, false);
    assert.equal(second.status, 'refused');
    assert.equal(second.after, good1.event_id);
    assert.equal(second.point, good1.event_id);
    assert.equal((mock.calls[1].body as Record<string, unknown>).after, good1.event_id);
    assert.deepEqual(listFunnelCards(runId, co).map((card) => card.stage_slug), ['main', 'plan']);
  } finally {
    warns.restore();
    mock.restore();
  }

  // A bad event first leaves no point at all, so the next pull starts from the beginning again.
  const co2 = company();
  const other2 = company();
  pairBox(co2);
  const badFirst = stepEvent(
    baseFor(other2, `run-${randomUUID()}`, `loc-${randomUUID()}`, `${other2}-marketing`),
    'plan',
    'working',
    { event_id: `bad-first-${randomUUID()}` },
    T0 + 1000,
  );
  const mock2 = mockFetch((call) => {
    const body = call.body as Record<string, unknown>;
    assert.equal(body.after, null);
    return answerFor(call, co2, [badFirst], String(badFirst.event_id));
  });
  const warns2 = captureWarnings();
  try {
    const res = await syncFunnelCloudEvents({ nowMs: T0 + 2000 });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'refused');
    assert.equal(res.after, null);
    assert.equal(res.point, null);
    assert.equal(res.stored, 0);
    assert.equal(queryOne('SELECT id FROM events WHERE id = ?', [funnelCloudSyncPointId(co2)]), undefined);
    assert.equal(listFunnelCards(String(badFirst.run_id), co2).length, 0);
    assert.ok(warns2.lines.some((line) => line.includes('another company')));
  } finally {
    warns2.restore();
    mock2.restore();
  }
});

// ---------------------------------------------------------------------------
// F119 origin doors — shared list from src/funnel-doors.json (incl. claude-nine).
// ---------------------------------------------------------------------------

test('F119-A6 every campaign origin door, including claude-nine, is accepted', async () => {
  assert.ok(FUNNEL_ORIGIN_DOORS.includes('claude-nine'), 'the shared door list keeps claude-nine');
  const co = company();
  pairBox(co);
  const events = FUNNEL_ORIGIN_DOORS.map((door, i) => {
    const runId = `run-${randomUUID()}`;
    const loc = `loc-${randomUUID()}`;
    const campaign = { ...campaignRecord(co, runId, loc), origin: { door } };
    return runEvent(baseFor(co, runId, loc), campaign, T0 + i * 1000);
  });
  const mock = mockFetch((call) => answerFor(call, co, events, String(events[events.length - 1].event_id)));
  try {
    const res = await syncFunnelCloudEvents({ trigger: 'minute', nowMs: T0 + 5000 });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'synced');
    assert.equal(res.stored, FUNNEL_ORIGIN_DOORS.length);
    assert.equal(res.point, events[events.length - 1].event_id);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// Signed door call and kill switch / unpaired / app refusal behaviour.
// ---------------------------------------------------------------------------

test('the pull is a signed read_events door call after the stored point and carries no company_id', async () => {
  const co = company();
  const publicKeyPem = pairBox(co);
  const mock = mockFetch((call) => answerFor(call, co, [], null));
  try {
    const res = await syncFunnelCloudEvents({ trigger: 'campaign_view', nowMs: T0 });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'idle');
    assert.equal(res.point, null);
    assert.equal(mock.calls.length, 1);
    const call = mock.calls[0];
    assert.equal(call.url, `${APP}/api/v1/doors`);
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.get('content-type'), 'application/json');
    assert.equal(call.headers.get('x-ufa-door-box'), BOX_ID);
    assert.equal(call.headers.get('x-ufa-door-time'), iso(T0));
    const body = call.body as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['after', 'call', 'door', 'request_key', 'run_id', 'version']);
    assert.equal(body.version, 1);
    assert.equal(body.call, 'read_events');
    assert.equal(body.door, 'schedule');
    assert.equal(body.after, null);
    assert.equal(body.run_id, null);
    assert.match(String(body.request_key), /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/);
    assert.equal('company_id' in body, false, 'the company comes from the pairing, never the body');
    const signature = Buffer.from(call.headers.get('x-ufa-door-signature') || '', 'base64url');
    assert.equal(signature.length, 64);
    assert.equal(
      cryptoVerify(
        null,
        Buffer.from(canonicalJson({ box_id: BOX_ID, timestamp: iso(T0), call: body }), 'utf8'),
        createPublicKey(publicKeyPem),
        signature,
      ),
      true,
    );
  } finally {
    mock.restore();
  }
});

test('the kill switch does nothing and says disabled; unpaired, refusal and unreachable leave the point alone', async () => {
  const co = company();
  pairBox(co);
  const events = [stepEvent(baseFor(co, `run-${randomUUID()}`, `loc-${randomUUID()}`), 'plan', 'working', {}, T0 + 1000)];
  const killMock = mockFetch(() => {
    throw new Error('the kill switch must not call the app');
  });
  process.env[FUNNEL_CLOUD_SYNC_KILL_SWITCH] = '1';
  try {
    const killed = await syncFunnelCloudEvents({ nowMs: T0 });
    assert.equal(killed.status, 'disabled');
    assert.equal(killed.skippedReason, 'disabled');
    assert.equal(killed.pulled, 0);
    assert.equal(killMock.calls.length, 0);
    assert.equal(queryOne('SELECT id FROM events WHERE id = ?', [funnelCloudSyncPointId(co)]), undefined);
    assert.equal(queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM funnel_events WHERE company_id = ?', [co])!.n, 0);
  } finally {
    delete process.env[FUNNEL_CLOUD_SYNC_KILL_SWITCH];
    killMock.restore();
  }

  // Unpaired does nothing and calls no one.
  run('DELETE FROM funnel_studio_pairing');
  const unpairedMock = mockFetch(() => {
    throw new Error('unpaired must not call the app');
  });
  try {
    const unpaired = await syncFunnelCloudEvents({ nowMs: T0 });
    assert.equal(unpaired.status, 'not_paired');
    assert.equal(unpaired.skippedReason, 'not paired');
    assert.equal(unpairedMock.calls.length, 0);
  } finally {
    unpairedMock.restore();
  }

  // App refusal and unreachable leave the stored point where it was.
  pairBox(co);
  const refusalMock = mockFetch(
    () =>
      new Response(JSON.stringify({ ok: false, refusal: 'slow_down', message: 'Slow down.' }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
  );
  try {
    const refused = await syncFunnelCloudEvents({ nowMs: T0 + 1000 });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 'refused');
    assert.equal(refused.error, 'slow_down');
    assert.equal(refused.point, null);
  } finally {
    refusalMock.restore();
  }

  const goodMock = mockFetch((call) => answerFor(call, co, events, String(events[0].event_id)));
  try {
    const good = await syncFunnelCloudEvents({ nowMs: T0 + 2000 });
    assert.equal(good.ok, true);
    assert.equal(good.point, events[0].event_id);
  } finally {
    goodMock.restore();
  }

  const laterMock = mockFetch(() => new Response(JSON.stringify({ ok: false, refusal: 'door_too_old' }), { status: 401 }));
  try {
    const later = await syncFunnelCloudEvents({ nowMs: T0 + 3000 });
    assert.equal(later.ok, false);
    assert.equal(later.after, events[0].event_id);
    assert.equal(later.point, events[0].event_id);
    assert.equal((laterMock.calls[0].body as Record<string, unknown>).after, events[0].event_id);
  } finally {
    laterMock.restore();
  }
});

// ---------------------------------------------------------------------------
// Shared door set (src/funnel-doors.json via FUNNEL_ORIGIN_DOORS): every
// canonical door, including claude-nine, is accepted; an unknown door is not.
// ---------------------------------------------------------------------------

test('canonical campaign origin doors include claude-nine and refuse an unknown door', async () => {
  const co = company();
  pairBox(co);
  const goodBase = baseFor(co, `run-${randomUUID()}`, `loc-${randomUUID()}`);
  const good = runEvent(goodBase, {
    ...campaignRecord(co, goodBase.run_id, goodBase.location_id),
    origin: { door: 'claude-nine' },
  });
  const badBase = baseFor(co, `run-${randomUUID()}`, `loc-${randomUUID()}`);
  const bad = runEvent(
    badBase,
    { ...campaignRecord(co, badBase.run_id, badBase.location_id), origin: { door: 'not-a-door' } },
    T0 + 1000,
  );
  const mock = mockFetch((call) => answerFor(call, co, [good, bad], String(bad.event_id)));
  try {
    const res = await syncFunnelCloudEvents({ nowMs: T0 + 2000 });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'refused');
    assert.equal(res.refusal?.event_id, bad.event_id);
    assert.equal(res.refusal?.reason, 'invalid_input');
    assert.equal(res.refusal?.detail, 'campaign.origin is not a known origin');
    assert.equal(
      queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM funnel_runs WHERE run_id = ?', [goodBase.run_id])!.n,
      1,
    );
    assert.equal(
      queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM funnel_runs WHERE run_id = ?', [badBase.run_id])!.n,
      0,
    );
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// Scheduler wiring: every minute, kill switch recorded as disabled.
// ---------------------------------------------------------------------------

test('the scheduler registers funnel-cloud-sync every minute and the kill switch reports disabled', async () => {
  const scheduler = await import('../../src/lib/jobs/scheduler');
  const job = scheduler.listJobs().find((entry) => entry.name === 'funnel-cloud-sync');
  assert.ok(job, 'funnel-cloud-sync is a registered job');
  assert.equal(job!.cron, FUNNEL_CLOUD_SYNC_CRON);
  assert.equal(FUNNEL_CLOUD_SYNC_CRON, '* * * * *');
  const fn = scheduler.__jobFnForTests('funnel-cloud-sync');
  assert.equal(typeof fn, 'function');
  process.env[FUNNEL_CLOUD_SYNC_KILL_SWITCH] = '1';
  const mock = mockFetch(() => {
    throw new Error('the kill switch must not call the app');
  });
  try {
    const result = (await fn!()) as { status?: string; skippedReason?: string };
    assert.equal(result.skippedReason, 'disabled');
    assert.equal(mock.calls.length, 0);
  } finally {
    delete process.env[FUNNEL_CLOUD_SYNC_KILL_SWITCH];
    mock.restore();
  }
});
