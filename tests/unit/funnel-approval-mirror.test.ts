/**
 * F121 — Command Center: the approvals mirror (CC5).
 *
 * Runs on the Node built-in test runner under tsx (node:test + node:assert, no
 * vitest import). Every test uses the real mirror library, the real inbox and
 * "waiting on you" readers and the real pairing/private-key file against an
 * isolated throwaway DB. The app is always a stand-in fetch, never a live host;
 * no test reads a credential, starts a browser or sends a message.
 */
import './_isolated-db';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { signTenantGrant, type TenantContext } from '../../src/lib/auth/tenant-context';
import { getDb } from '../../src/lib/db';
import { createApprovalRequest, listApprovalRequests, loadApprovalRequest, type ApprovalRequest } from '../../src/lib/approval-requests';
import { listAttention } from '../../src/lib/attention';
import { getFunnelApproval } from '../../src/lib/funnel-runs';
import {
  canonicalJson,
  funnelStudioPrivateKeyPath,
  loadFunnelStudioPairing,
  ownerIdForIdentity,
  pairFunnelStudio,
  type FunnelStudioPairing,
} from '../../src/lib/funnel-studio-pair';
import {
  APP_NOT_CONNECTED_NOTE,
  APP_UNREACHABLE_NOTE,
  MIRROR_LINK_LABEL,
  appApprovalSummary,
  decideMirroredApproval,
  decideMirroredApprovalFromHeaders,
  isMirroredApprovalRequest,
  mirrorAppApproval,
  mirrorDecisionRequestKey,
  validateAppApproval,
} from '../../src/lib/funnel-approval-mirror';
import { ApprovalCard } from '../../src/components/approvals/ApprovalCard';
import { decideApprovalRequest } from '../../src/lib/approval-requests';
import { decideApprovalFromChat } from '../../src/lib/chat-approvals';
import { checkPlainMessage } from '../../src/lib/plain-message';
import { composeFanoutMessage, loadOpenFanoutItems, sweepApprovalNotices } from '../../src/lib/jobs/trust-engine';
import { FIXTURE, appModule, buildAppApprovals, type AppApprovalSample } from '../fixtures/funnel-studio-approvals.make';

const HOST = 'cc.f121.test';
const APP = 'https://app.f121.test';
const BOX = 'https://cc.f121.test';
const TENANT = 'tenant-f121';
const COMPANY = 'company-from-app';
const BOX_ID = 'box_from_app';
const OWNER = 'owner_f121';
const OWNER_EMAIL = 'owner@f121.test';
const STRANGER = 'not_the_owner';
const LOCATION = 'location_f121';
const RUN = 'run_f121';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const DECIDED_AT = '2026-12-23T12:05:00Z';
const INSTALLATION = 'install-f121';

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  [HOST]: {
    tenantId: TENANT,
    companyId: 'default',
    kind: 'self',
    installationId: INSTALLATION,
    subjects: [OWNER, OWNER_EMAIL],
  },
});
process.env.MC_TENANT_SESSION_SECRET = 'f121-test-session-secret';
process.env.MC_API_TOKEN = 'f121-test-operator-token';
process.env.CC_PUBLIC_URL = BOX;
process.env.FUNNEL_STUDIO_APP_URL = APP;

function futureTime(): string {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function baseApproval(): Record<string, any> {
  return {
    approval_id: 'approval_demo_1',
    company_id: COMPANY,
    location_id: LOCATION,
    run_id: RUN,
    request: {
      kind: 'publish',
      action: 'page.publish',
      object: { kind: 'page', id: 'run_f121:solo:A', revision: 3 },
      plan: 'Publish the page for solo owners, both versions, with an even split.',
      audience: 'Solo owners who clicked the ad',
      amount: null,
      expires_at: futureTime(),
      undo: 'The page goes back to a draft and the live page is restored.',
    },
    status: 'pending',
    decided_by: null,
    decided_at: null,
    decided_in: null,
    publish_detail: {
      pages: [
        {
          page_id: 'run_f121:solo',
          page_name: 'Solo owners page',
          address: 'https://www.example.com/solo',
          split: 'Even split, 50 percent each',
          versions: [
            {
              version: 'A',
              version_name: 'Version A',
              look: 'passed',
              look_lines: [],
              narrow_picture_ref: 'media_page_a_phone',
              wide_picture_ref: 'media_page_a_desktop',
              measured_checks: [
                { check_name: 'Page checks', passed: true, detail: null },
                { check_name: 'Contrast', passed: true, detail: null },
              ],
            },
            {
              version: 'B',
              version_name: 'Version B',
              look: 'round 2 of 3',
              look_lines: ['Second look passed after one repair.'],
              narrow_picture_ref: 'media_page_b_phone',
              wide_picture_ref: 'media_page_b_desktop',
              measured_checks: [{ check_name: 'Page checks', passed: true, detail: null }],
            },
          ],
        },
      ],
    },
  };
}

function deepMerge(target: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function approvalFixture(patch: Record<string, any> = {}): Record<string, any> {
  return deepMerge(baseApproval(), patch);
}

function decidedFixture(
  status: 'approved' | 'changes_requested',
  patch: Record<string, any> = {},
): Record<string, any> {
  return approvalFixture({
    status,
    decided_by: { kind: 'owner', id: OWNER },
    decided_at: DECIDED_AT,
    decided_in: 'app',
    ...patch,
  });
}

interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, any>;
}

function mockFetch(handler: (call: FetchCall) => Response | Promise<Response>): {
  calls: FetchCall[];
  restore: () => void;
} {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let body: Record<string, any> = {};
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as Record<string, any>;
      } catch {
        body = {};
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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

async function pairBox(): Promise<FunnelStudioPairing> {
  const mock = mockFetch((call) => {
    assert.equal(call.url, `${APP}/api/pair`, 'pairing calls only the app pairing endpoint');
    return jsonResponse(
      {
        ok: true,
        box: {
          box_id: BOX_ID,
          company_id: COMPANY,
          public_key: call.body.public_key,
          box_address: call.body.box_address,
          paired_at: '2026-12-23T12:00:00Z',
        },
      },
      201,
    );
  });
  try {
    return await pairFunnelStudio({ code: 'one-time-code-1234567890', nowMs: T0 });
  } finally {
    mock.restore();
  }
}

async function cookieFor(subject: string): Promise<string> {
  const token = await signTenantGrant({
    purpose: 'session',
    tenantId: TENANT,
    companyId: 'default',
    subject,
    host: HOST,
    installationId: INSTALLATION,
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce: `n-${subject}-${Date.now()}`,
  });
  return `mc_tenant_session=${token}`;
}

function headersFor(init: { cookie?: string; bearer?: string } = {}): Headers {
  const headers: Record<string, string> = { host: HOST };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  return new Request(`http://${HOST}/x`, { headers }).headers;
}

function independentCanonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map(independentCanonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${independentCanonical(record[key])}`)
    .join(',')}}`;
}

function assertFreshPass(pass: Record<string, any>, pairing: FunnelStudioPairing, expectedOwner: string): void {
  assert.deepEqual(Object.keys(pass).sort(), [
    'audience', 'box_id', 'company_id', 'expires_at', 'issued_at', 'owner_id', 'pass_id', 'signature',
  ]);
  assert.equal(pass.company_id, COMPANY);
  assert.equal(pass.box_id, BOX_ID);
  assert.equal(pass.owner_id, expectedOwner);
  assert.equal(pass.audience, APP);
  assert.match(String(pass.issued_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(String(pass.expires_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(Date.parse(String(pass.expires_at)) - Date.parse(String(pass.issued_at)), 60_000);
  const { signature, ...unsigned } = pass;
  assert.equal(independentCanonical(pass), canonicalJson(pass));
  const ok = cryptoVerify(
    null,
    Buffer.from(independentCanonical(unsigned), 'utf8'),
    createPublicKey(pairing.public_key),
    Buffer.from(String(signature), 'base64url'),
  );
  assert.equal(ok, true, 'the fresh pass verifies against the paired public key');
}

function attentionForTenant() {
  return listAttention({ tenantId: TENANT, companyId: 'default', sharedHost: false });
}

function approvalAttentionCount(): number {
  return attentionForTenant().items.filter((item) => item.source === 'approval').length;
}

function renderCard(requestId: string): string {
  const item = loadApprovalRequest(TENANT, requestId);
  assert.ok(item, 'the mirrored request exists in the inbox');
  return renderToStaticMarkup(React.createElement(ApprovalCard, { item, detail: true }));
}

function launchApprovalCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM launch_approvals').get() as { n: number }).n;
}

beforeEach(async () => {
  const db = getDb();
  db.prepare('DELETE FROM approval_requests').run();
  db.prepare('DELETE FROM funnel_approvals').run();
  db.prepare('DELETE FROM funnel_studio_pairing').run();
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  process.env.CC_PUBLIC_URL = BOX;
  process.env.FUNNEL_STUDIO_APP_URL = APP;
  await pairBox();
});

after(() => {
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
});

// ---------------------------------------------------------------------------
// F121-A1 — one app approval makes one inbox row and one "waiting on you" row.
// ---------------------------------------------------------------------------

test('F121-A1: one app approval makes one inbox row and one waiting-on-you row', () => {
  const approval = approvalFixture();
  const first = mirrorAppApproval(approval);
  assert.equal(first.status, 201);
  assert.equal(first.payload.replayed, false);
  assert.equal(first.payload.request_id, 'approval_demo_1');
  assert.equal(first.payload.status, 'pending');

  const inbox = listApprovalRequests(TENANT, 'all', 100);
  assert.equal(inbox.length, 1);
  const row = inbox[0];
  assert.equal(row.request_id, 'approval_demo_1');
  assert.equal(row.kind, 'publish');
  assert.equal(row.location_id, LOCATION);
  assert.equal(row.action, 'page.publish');
  assert.equal(row.object_key, 'run_f121:solo:A');
  assert.equal(row.status, 'pending');
  assert.equal(row.title, 'Publish the page for solo owners, both versions, with an even split.');
  assert.match(row.summary, /^Plan: Publish the page/);
  assert.match(row.summary, /Audience: Solo owners who clicked the ad/);
  assert.match(row.summary, /Goes live: Solo owners page \(run_f121:solo\) at https:\/\/www\.example\.com\/solo/);
  assert.equal(row.path, '/approvals/approval_demo_1');
  const link = row.preview.links?.find((candidate) => candidate.label === MIRROR_LINK_LABEL);
  assert.ok(link, 'the inbox row carries the Open in Funnel Studio link');
  assert.equal(link.url, APP);

  const waiting = attentionForTenant();
  assert.equal(waiting.count, 1);
  assert.equal(waiting.items.length, 1);
  assert.equal(waiting.items[0].source, 'approval');
  assert.equal(waiting.items[0].key, 'approval:approval_demo_1');
  assert.equal(waiting.items[0].link, '/approvals/approval_demo_1');

  const projected = getFunnelApproval({ companyId: COMPANY, locationId: LOCATION }, 'approval_demo_1');
  assert.ok(projected);
  assert.equal(projected.status, 'pending');
  assert.equal(projected.approval_id, 'approval_demo_1');

  // The same app approval twice is a replay, never a second row.
  const again = mirrorAppApproval(approval);
  assert.equal(again.status, 200);
  assert.equal(again.payload.replayed, true);
  assert.equal(listApprovalRequests(TENANT, 'all', 100).length, 1);
  assert.equal(approvalAttentionCount(), 1);
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM approval_requests').get() as { n: number }).n, 1);
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM funnel_approvals').get() as { n: number }).n, 1);

  const html = renderCard('approval_demo_1');
  assert.match(html, /Open in Funnel Studio/);
  assert.match(html, /data-testid="mirror-decision-form"/);
  assert.match(html, />Approve</);
  assert.match(html, />Decline</);
  assert.match(html, /Waiting for you/);

  // A second approval adds exactly one row to each list.
  const second = approvalFixture({ approval_id: 'approval_demo_2', request: { plan: 'Second plan for the second audience.' } });
  assert.equal(mirrorAppApproval(second).status, 201);
  assert.equal(listApprovalRequests(TENANT, 'all', 100).length, 2);
  assert.equal(approvalAttentionCount(), 2);
});

// ---------------------------------------------------------------------------
// F121-A2 — a decision reaches the app once; unreachable keeps the row open.
// ---------------------------------------------------------------------------

test('F121-A2: a decision made here reaches the app once; unreachable keeps the row open and says so', async () => {
  const approval = approvalFixture();
  assert.equal(mirrorAppApproval(approval).status, 201);
  const headers = headersFor({ cookie: await cookieFor(OWNER) });
  const pairing = loadFunnelStudioPairing()!;
  const launchBefore = launchApprovalCount();

  // The app cannot be reached: one attempt, row stays open with the plain line.
  const downCalls: FetchCall[] = [];
  const down = mockFetch((call) => {
    downCalls.push(call);
    throw new TypeError('fetch failed');
  });
  let out: Awaited<ReturnType<typeof decideMirroredApprovalFromHeaders>>;
  try {
    out = await decideMirroredApprovalFromHeaders(headers, 'approval_demo_1', 'approve');
  } finally {
    down.restore();
  }
  assert.equal(out.status, 503);
  assert.equal(out.payload.error, 'app_unreachable');
  assert.equal(out.payload.rowOpen, true);
  assert.equal(out.payload.message, APP_UNREACHABLE_NOTE);
  assert.equal(downCalls.length, 1, 'exactly one send attempt');
  assert.equal(downCalls[0].url, `${APP}/api/approvals/approval_demo_1/decision`);
  assert.equal(downCalls[0].method, 'POST');
  assert.equal(downCalls[0].body.approval_id, 'approval_demo_1');
  assert.equal(downCalls[0].body.decision, 'approve');
  assert.equal(downCalls[0].body.request_key, mirrorDecisionRequestKey('approval_demo_1', 'approve'));
  const pass1 = downCalls[0].body.pass as Record<string, any>;
  assertFreshPass(pass1, pairing, OWNER);

  let row = loadApprovalRequest(TENANT, 'approval_demo_1')!;
  assert.equal(row.status, 'pending', 'an unreachable app leaves the row open');
  assert.equal(row.decision_note, APP_UNREACHABLE_NOTE);
  assert.equal(approvalAttentionCount(), 1);
  assert.equal(getFunnelApproval({ companyId: COMPANY, locationId: LOCATION }, 'approval_demo_1')!.status, 'pending');
  let html = renderCard('approval_demo_1');
  assert.match(html, /Funnel Studio cannot be reached right now\. Try again in a few minutes\./);
  assert.match(html, /data-testid="mirror-decision-form"/);
  assert.equal(launchApprovalCount(), launchBefore, 'no local launch approval is minted');

  // The retry is answered: row becomes approved only after the app confirms.
  const confirmed = decidedFixture('approved', { approval_id: 'approval_demo_1', decided_in: 'command_center' });
  const upCalls: FetchCall[] = [];
  const up = mockFetch((call) => {
    upCalls.push(call);
    return jsonResponse({ ok: true, approval: confirmed }, 200);
  });
  let ok: Awaited<ReturnType<typeof decideMirroredApprovalFromHeaders>>;
  try {
    ok = await decideMirroredApprovalFromHeaders(headers, 'approval_demo_1', 'approve');
  } finally {
    up.restore();
  }
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.status, 'approved');
  assert.equal(upCalls.length, 1);
  assert.equal(upCalls[0].body.request_key, downCalls[0].body.request_key, 'a retry keeps the same request key');
  const pass2 = upCalls[0].body.pass as Record<string, any>;
  assertFreshPass(pass2, pairing, OWNER);
  assert.notEqual(pass2.pass_id, pass1.pass_id, 'every send carries a fresh pass');

  row = loadApprovalRequest(TENANT, 'approval_demo_1')!;
  assert.equal(row.status, 'approved');
  assert.equal(row.decided_by, OWNER);
  assert.equal(row.decided_at, DECIDED_AT);
  assert.equal(row.decision_note, null);
  assert.equal(approvalAttentionCount(), 0, 'a decided approval leaves the waiting-on-you list');
  assert.equal(listApprovalRequests(TENANT, 'all', 100).length, 1);
  const projected = getFunnelApproval({ companyId: COMPANY, locationId: LOCATION }, 'approval_demo_1')!;
  assert.equal(projected.status, 'approved');
  assert.equal(projected.decided_in, 'command_center');
  assert.equal(launchApprovalCount(), launchBefore, 'no local launch approval is minted');

  html = renderCard('approval_demo_1');
  assert.match(html, /Approved/);
  assert.match(html, /Open in Funnel Studio/);
  assert.equal(html.includes('mirror-decision-form'), false);
  assert.equal(html.includes('>Approve<'), false);

  // A second decision goes nowhere: the row is decided and no call is made.
  const none = mockFetch(() => {
    throw new Error('a decided approval must not reach the app again');
  });
  let again: Awaited<ReturnType<typeof decideMirroredApprovalFromHeaders>>;
  try {
    again = await decideMirroredApprovalFromHeaders(headers, 'approval_demo_1', 'approve');
  } finally {
    none.restore();
  }
  assert.equal(again.status, 409);
  assert.equal(again.payload.error, 'already_decided');
  assert.equal(none.calls.length, 0);

  // No pass value is written anywhere in the database.
  const stored = JSON.stringify(getDb().prepare('SELECT * FROM approval_requests').all())
    + JSON.stringify(getDb().prepare('SELECT * FROM funnel_approvals').all());
  assert.equal(stored.includes(String(pass1.signature)), false);
  assert.equal(stored.includes(String(pass2.signature)), false);
});

test('F121-A2 edge: a missing key or an unpaired box keeps the row open and says so', async () => {
  assert.equal(mirrorAppApproval(approvalFixture({ approval_id: 'approval_no_key' })).status, 201);
  const headers = headersFor({ cookie: await cookieFor(OWNER) });
  const none = mockFetch(() => {
    throw new Error('no send without a fresh pass');
  });
  try {
    fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
    const missingKey = await decideMirroredApprovalFromHeaders(headers, 'approval_no_key', 'approve');
    assert.equal(missingKey.status, 503);
    assert.equal(missingKey.payload.error, 'key_unavailable');
    assert.equal(missingKey.payload.rowOpen, true);
    let row = loadApprovalRequest(TENANT, 'approval_no_key')!;
    assert.equal(row.status, 'pending');
    assert.match(row.decision_note ?? '', /key is not available/i);

    getDb().prepare('DELETE FROM funnel_studio_pairing').run();
    const unpaired = await decideMirroredApprovalFromHeaders(headers, 'approval_no_key', 'approve');
    assert.equal(unpaired.status, 409);
    assert.equal(unpaired.payload.error, 'not_connected');
    row = loadApprovalRequest(TENANT, 'approval_no_key')!;
    assert.equal(row.status, 'pending');
    assert.equal(row.decision_note, APP_NOT_CONNECTED_NOTE);
    assert.equal(none.calls.length, 0);
  } finally {
    none.restore();
  }
});

// ---------------------------------------------------------------------------
// F121-A3 — a decision already made in the app shows decided, never re-decided.
// ---------------------------------------------------------------------------

test('F121-A3: a decision already made in the app shows here as decided and cannot be decided again', async () => {
  const headers = headersFor({ cookie: await cookieFor(OWNER) });

  // The app's decided approval arrives: the row shows it decided.
  const pending = approvalFixture({ approval_id: 'approval_decided_in_app' });
  assert.equal(mirrorAppApproval(pending).status, 201);
  const decidedInApp = decidedFixture('approved', { approval_id: 'approval_decided_in_app', decided_in: 'app' });
  const synced = mirrorAppApproval(decidedInApp);
  assert.equal(synced.status, 200);
  assert.equal(synced.payload.status, 'approved');
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM approval_requests').get() as { n: number }).n, 1);

  const row = loadApprovalRequest(TENANT, 'approval_decided_in_app')!;
  assert.equal(row.status, 'approved');
  assert.equal(row.decided_by, OWNER);
  assert.equal(row.decided_at, DECIDED_AT);
  assert.equal(approvalAttentionCount(), 0);
  assert.equal(getFunnelApproval({ companyId: COMPANY, locationId: LOCATION }, 'approval_decided_in_app')!.decided_in, 'app');

  let html = renderCard('approval_decided_in_app');
  assert.match(html, /Approved/);
  assert.equal(html.includes('mirror-decision-form'), false);
  assert.equal(html.includes('>Approve<'), false);

  const none = mockFetch(() => {
    throw new Error('a decision already made in the app must not be sent again');
  });
  let refused: Awaited<ReturnType<typeof decideMirroredApprovalFromHeaders>>;
  try {
    refused = await decideMirroredApprovalFromHeaders(headers, 'approval_decided_in_app', 'approve');
  } finally {
    none.restore();
  }
  assert.equal(refused.status, 409);
  assert.equal(refused.payload.error, 'already_decided');
  assert.equal(none.calls.length, 0);

  // A late pending copy never reopens the decided row.
  const late = mirrorAppApproval(pending);
  assert.equal(late.status, 200);
  assert.equal(late.payload.replayed, true);
  assert.equal(loadApprovalRequest(TENANT, 'approval_decided_in_app')!.status, 'approved');
  assert.equal(getFunnelApproval({ companyId: COMPANY, locationId: LOCATION }, 'approval_decided_in_app')!.status, 'approved');

  // A stale open row meets the app's first decision: the app's answer wins and locks the row.
  const stale = approvalFixture({ approval_id: 'approval_stale_declined' });
  assert.equal(mirrorAppApproval(stale).status, 201);
  const appDeclined = decidedFixture('changes_requested', { approval_id: 'approval_stale_declined', decided_in: 'app' });
  const answerCalls: FetchCall[] = [];
  const answer = mockFetch((call) => {
    answerCalls.push(call);
    return jsonResponse({ ok: true, approval: appDeclined }, 200);
  });
  let out: Awaited<ReturnType<typeof decideMirroredApprovalFromHeaders>>;
  try {
    out = await decideMirroredApprovalFromHeaders(headers, 'approval_stale_declined', 'approve');
  } finally {
    answer.restore();
  }
  assert.equal(answerCalls.length, 1);
  assert.equal(out.status, 200);
  assert.equal(out.payload.status, 'declined');
  const staleRow = loadApprovalRequest(TENANT, 'approval_stale_declined')!;
  assert.equal(staleRow.status, 'changes_requested');
  assert.equal(staleRow.decided_by, OWNER);
  assert.equal(approvalAttentionCount(), 0);

  html = renderCard('approval_stale_declined');
  assert.match(html, /Declined/);
  assert.equal(html.includes('mirror-decision-form'), false);
  assert.equal(html.includes('>Decline<'), false);

  const none2 = mockFetch(() => {
    throw new Error('the row was decided by the app; no second send');
  });
  let again: Awaited<ReturnType<typeof decideMirroredApprovalFromHeaders>>;
  try {
    again = await decideMirroredApprovalFromHeaders(headers, 'approval_stale_declined', 'decline');
  } finally {
    none2.restore();
  }
  assert.equal(again.status, 409);
  assert.equal(again.payload.error, 'already_decided');
  assert.equal(none2.calls.length, 0);
});

// ---------------------------------------------------------------------------
// F121-A4 — only the signed-in registered owner can decide.
// ---------------------------------------------------------------------------

test('F121-A4: only the signed-in registered owner can decide', async () => {
  assert.equal(mirrorAppApproval(approvalFixture({ approval_id: 'approval_owner_only' })).status, 201);
  const pairing = loadFunnelStudioPairing()!;
  const calls: FetchCall[] = [];
  const app = mockFetch((call) => {
    calls.push(call);
    const body = call.body;
    const status = body.decision === 'approve' ? 'approved' : 'changes_requested';
    return jsonResponse(
      {
        ok: true,
        approval: decidedFixture(status, {
          approval_id: String(body.approval_id),
          decided_by: { kind: 'owner', id: String(body.pass.owner_id) },
          decided_in: 'command_center',
        }),
      },
      200,
    );
  });
  try {
    const anonymous = await decideMirroredApprovalFromHeaders(headersFor({}), 'approval_owner_only', 'approve');
    assert.equal(anonymous.status, 403);
    assert.equal(anonymous.payload.error, 'tenant_identity_required');

    const bearer = await decideMirroredApprovalFromHeaders(
      headersFor({ bearer: process.env.MC_API_TOKEN }),
      'approval_owner_only',
      'approve',
    );
    assert.equal(bearer.status, 403);
    assert.equal(bearer.payload.error, 'owner_required');

    const stranger = await decideMirroredApprovalFromHeaders(
      headersFor({ cookie: await cookieFor(STRANGER) }),
      'approval_owner_only',
      'approve',
    );
    assert.equal(stranger.status, 403);
    assert.equal(stranger.payload.error, 'owner_required');

    const operatorCtx: TenantContext = {
      tenantId: TENANT,
      companyId: 'default',
      clientId: null,
      kind: 'self',
      subject: 'operator:api',
      host: HOST,
      installationId: INSTALLATION,
    };
    const direct = await decideMirroredApproval(operatorCtx, 'approval_owner_only', 'approve');
    assert.equal(direct.status, 403);
    assert.equal(direct.payload.error, 'owner_required');

    assert.equal(calls.length, 0, 'no refused caller reaches the app');
    assert.equal(loadApprovalRequest(TENANT, 'approval_owner_only')!.status, 'pending');

    // The signed-in registered owner decides: one call, a fresh pass for that owner and paired company.
    const owner = await decideMirroredApprovalFromHeaders(
      headersFor({ cookie: await cookieFor(OWNER) }),
      'approval_owner_only',
      'approve',
    );
    assert.equal(owner.status, 200);
    assert.equal(owner.payload.status, 'approved');
    assert.equal(calls.length, 1);
    assertFreshPass(calls[0].body.pass, pairing, OWNER);
    assert.equal(calls[0].body.request_key, mirrorDecisionRequestKey('approval_owner_only', 'approve'));
    assert.equal(loadApprovalRequest(TENANT, 'approval_owner_only')!.status, 'approved');

    // A registered owner email identity is the owner too; the pass names its opaque owner id.
    assert.equal(mirrorAppApproval(approvalFixture({ approval_id: 'approval_owner_email' })).status, 201);
    const emailOwner = await decideMirroredApprovalFromHeaders(
      headersFor({ cookie: await cookieFor(OWNER_EMAIL) }),
      'approval_owner_email',
      'decline',
    );
    assert.equal(emailOwner.status, 200);
    assert.equal(emailOwner.payload.status, 'declined');
    assert.equal(calls.length, 2);
    assertFreshPass(calls[1].body.pass, pairing, ownerIdForIdentity(OWNER_EMAIL));
    assert.equal(loadApprovalRequest(TENANT, 'approval_owner_email')!.status, 'changes_requested');
    assert.equal(renderCard('approval_owner_email').includes('Declined'), true);
  } finally {
    app.restore();
  }
});

// ---------------------------------------------------------------------------
// Refusals, closed approvals and the unchanged local approval card.
// ---------------------------------------------------------------------------

test('bad shapes, another company and an unpaired box are refused and write nothing', () => {
  assert.equal(validateAppApproval(baseApproval()).ok, true);

  const badShape = mirrorAppApproval({ approval_id: 'only_an_id' });
  assert.equal(badShape.status, 400);
  assert.equal(badShape.payload.error, 'invalid_approval');

  const extraField = mirrorAppApproval(approvalFixture({ surprise: 1 }));
  assert.equal(extraField.status, 400);

  const noPublishDetail = mirrorAppApproval(approvalFixture({ approval_id: 'approval_no_detail', publish_detail: null }));
  assert.equal(noPublishDetail.status, 400);

  const otherCompany = mirrorAppApproval(approvalFixture({ approval_id: 'approval_other', company_id: 'company_other' }));
  assert.equal(otherCompany.status, 403);
  assert.equal(otherCompany.payload.error, 'company_mismatch');
  assert.equal(listApprovalRequests(TENANT, 'all', 100).length, 0);

  // A closed approval shows closed and never sits in waiting on you.
  const closed = approvalFixture({ approval_id: 'approval_expired', status: 'expired', decided_by: null, decided_at: null, decided_in: null });
  const madeClosed = mirrorAppApproval(closed);
  assert.equal(madeClosed.status, 201);
  assert.equal(madeClosed.payload.status, 'expired');
  assert.equal(loadApprovalRequest(TENANT, 'approval_expired')!.status, 'expired');
  assert.equal(approvalAttentionCount(), 0);
  assert.match(renderCard('approval_expired'), /Expired/);

  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  const unpaired = mirrorAppApproval(approvalFixture({ approval_id: 'approval_unpaired' }));
  assert.equal(unpaired.status, 409);
  assert.equal(unpaired.payload.error, 'not_connected');
  assert.equal(loadApprovalRequest(TENANT, 'approval_unpaired'), null);
  const validBase = validateAppApproval(baseApproval());
  assert.equal(validBase.ok, true);
  if (validBase.ok) assert.match(appApprovalSummary(validBase.value), /Goes live: Solo owners page/);
});

test('F107-A4: a page whose live address is not known yet is mirrored, and the owner reads that', () => {
  const approval = baseApproval();
  approval.publish_detail.pages[0].address = null;
  const checked = validateAppApproval(approval);
  assert.equal(checked.ok, true);
  if (checked.ok) assert.match(appApprovalSummary(checked.value), /Goes live: Solo owners page \(run_f121:solo\) at a live address that is not known yet\. Split:/);
  approval.publish_detail.pages[0].address = 'not-an-address';
  assert.equal(validateAppApproval(approval).ok, false);
});

test('a Command Center approval keeps its own Approve and Request changes buttons and never reads as mirrored', () => {
  const ctx: TenantContext = {
    tenantId: TENANT,
    companyId: 'default',
    clientId: null,
    kind: 'self',
    subject: 'operator:api',
    host: HOST,
    installationId: INSTALLATION,
  };
  const created = createApprovalRequest(ctx, {
    kind: 'publish',
    location_id: LOCATION,
    action: 'page.publish',
    object_key: 'local-request-1',
    plan_sha256: 'a'.repeat(64),
    title: 'Local plan',
    summary: 'A Command Center request, not mirrored.',
    preview: { text: 'Local preview' },
    requested_by: 'agent',
    expires_at: futureTime(),
  });
  assert.equal(created.status, 201);
  const requestId = String(created.payload.request_id);
  const item = loadApprovalRequest(TENANT, requestId) as ApprovalRequest;
  assert.ok(item);
  assert.equal(isMirroredApprovalRequest(item), false);
  const html = renderToStaticMarkup(React.createElement(ApprovalCard, { item, detail: true }));
  assert.match(html, />Approve</);
  assert.match(html, />Request changes</);
  assert.equal(html.includes('mirror-decision-form'), false);
});

// ---------------------------------------------------------------------------
// CCMIRROR - what Funnel Studio really sends, built by its own code (see the
// fixture's maker), is taken and shown whole; anything else stays refused.
// ---------------------------------------------------------------------------

const APP_SAMPLES = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as AppApprovalSample[];
const sample = (name: string) => structuredClone(APP_SAMPLES.find((one) => one.name === name)!.approval);
const asHtml = (text: string) => renderToStaticMarkup(React.createElement('p', null, text)).slice(3, -4);

test('CCMIRROR: every approval the app builds is mirrored and the owner reads the same lines, whole', () => {
  assert.deepEqual(
    Array.from(new Set(APP_SAMPLES.map((one) => one.approval.request.kind))).sort(),
    ['automation_write', 'paid_asset_budget', 'paid_launch', 'plan_build', 'publish', 'report_delivery', 'traffic_routing'],
  );
  for (const { name, approval, lines } of APP_SAMPLES) {
    const made = mirrorAppApproval(approval);
    assert.ok(made.status === 201 || made.status === 200, `${name}: ${JSON.stringify(made.payload)}`);
    assert.equal(mirrorAppApproval(approval).payload.replayed, true, `${name}: the same approval again is a replay`);
    const row = loadApprovalRequest(TENANT, approval.approval_id)!;
    assert.deepEqual(row.summary.split('\n'), lines, name);
    assert.equal(row.preview.text, row.summary);
    assert.deepEqual(row.plan_answers, approval.request.plan_answers, name);
    assert.deepEqual(getFunnelApproval({ companyId: COMPANY, locationId: LOCATION }, approval.approval_id)!.request, approval.request);
    const html = renderCard(approval.approval_id);
    for (const line of lines) assert.ok(html.includes(asHtml(line)), `${name}: the card shows "${line.slice(0, 60)}"`);
  }
  assert.equal(Array.from(sample('longest_words').request.plan as string).length, 2500);
  assert.ok(APP_SAMPLES.find((one) => one.name === 'publish_all_pages')!.lines.join('\n').length > 4000);
});

test('CCMIRROR: a follow-up approval shows both answers beside the buttons', () => {
  const approval = sample('follow_up_many');
  assert.equal(mirrorAppApproval(approval).status, 201);
  const html = renderCard(approval.approval_id);
  assert.match(html, /data-testid="approval-plan-answers"/);
  assert.match(html, /drafted only, not switched on/);
  assert.match(html, /one person can go through it more than once/);
  assert.match(html, /data-testid="mirror-decision-form"/);
});

test('CCMIRROR: unknown keys, other answers and longer words stay refused', () => {
  const bad: Array<[string, (request: Record<string, any>) => void]> = [
    ['an unknown key', (r) => { r.surprise = 1; }],
    ['an answer that switches it on', (r) => { r.plan_answers.publish = 'LIVE'; }],
    ['an unknown re-entry answer', (r) => { r.plan_answers.reentry = 'TWICE'; }],
    ['a third answer', (r) => { r.plan_answers.extra = 1; }],
    ['empty answers', (r) => { r.plan_answers = null; }],
    ['answers on another kind', (r) => { r.kind = 'automation_write'; }],
    ['a plan of 2501 characters', (r) => { r.plan = 'x'.repeat(2501); }],
    ['a plan of two lines', (r) => { r.plan = 'one\ntwo'; }],
    ['an audience of 301 characters', (r) => { r.audience = 'x'.repeat(301); }],
  ];
  for (const [name, spoil] of bad) {
    const approval = sample('follow_up_once');
    spoil(approval.request);
    assert.equal(mirrorAppApproval(approval).status, 400, name);
  }
  assert.equal(listApprovalRequests(TENANT, 'all', 100).length, 0);
});

test('CCMIRROR: only the mirror answers an app approval, and no notice asks for a chat reply to one', () => {
  const approval = sample('follow_up_once');
  assert.equal(mirrorAppApproval(approval).status, 201);
  const ctx = (subject: string): TenantContext => ({
    tenantId: TENANT, companyId: 'default', clientId: null, kind: 'self', subject, host: HOST, installationId: INSTALLATION,
  });
  const before = launchApprovalCount();
  const local = decideApprovalRequest(ctx(OWNER), approval.approval_id, { decision: 'approve' });
  const chat = decideApprovalFromChat(ctx('operator:api'), approval.approval_id, {
    decision: 'approve', channel: 'sms', source_message_ref: 'sms:client:1', verbatim_text: 'yes', received_at: new Date().toISOString(),
  });
  for (const out of [local, chat]) assert.deepEqual([out.status, out.payload.error], [409, 'answer_on_approvals_page']);
  assert.equal(loadApprovalRequest(TENANT, approval.approval_id)!.status, 'pending');
  assert.equal(launchApprovalCount(), before);

  assert.equal(loadApprovalRequest(TENANT, approval.approval_id)!.short_code, approval.approval_id.slice(4, 10));
  const notice = composeFanoutMessage(loadOpenFanoutItems().find((item) => item.item_id === approval.approval_id)!);
  assert.deepEqual(checkPlainMessage(notice).problems, []);
  const sent: string[] = [];
  process.env.OPENCLAW_OWNER_CHAT_ID = '700000001'; // a made-up chat; `send` below is a stand-in
  sweepApprovalNotices({ now: new Date(Date.now() + 25 * 3600 * 1000), send: (_target, message) => { sent.push(message); return true; } });
  delete process.env.OPENCLAW_OWNER_CHAT_ID;
  assert.equal(sent.length, 1, 'the reminder is still sent');
  for (const message of [notice, ...sent]) {
    assert.doesNotMatch(message, /reply/i);
    assert.match(message, /Approvals/);
  }
});

// With a Funnel Studio checkout beside this one, the fixture must be what its code builds today,
// and one yes goes through its real decision route and back.
const APP_CHECKOUT = process.env.FUNNEL_STUDIO_DIR;
if (APP_CHECKOUT) {
  test('CCMIRROR live: the fixture is what the app builds today', async () => {
    assert.deepEqual(JSON.parse(JSON.stringify(await buildAppApprovals(APP_CHECKOUT))), APP_SAMPLES);
  });

  test('CCMIRROR live: a yes given here is taken by the real app route, and its answer by this mirror', async () => {
    const app = await appModule(APP_CHECKOUT, 'approvals.ts');
    const { MemoryAuthStore } = await appModule(APP_CHECKOUT, 'auth/store.ts');
    const appOwner = 'a0000000-0000-4000-8000-000000000001';
    const authStore = new MemoryAuthStore();
    authStore.addBox({ id: BOX_ID, company_id: COMPANY, public_key: loadFunnelStudioPairing()!.public_key, box_address: BOX, owner_user_id: appOwner });
    authStore.addMembership(COMPANY, appOwner, 'owner');
    const store = new app.MemoryApprovalsStore();
    const ran: string[] = [];
    const handlers = app.makeApprovalsHandlers(() => ({
      verifier: null, authStore, appAddress: APP, store, approvalEvents: null,
      runApprovedAction: (one: Record<string, any>) => { ran.push(one.status); },
    }));
    const headers = headersFor({ cookie: await cookieFor(OWNER) });
    for (const [name, decision, status] of [
      ['follow_up_once', 'approve', 'approved'], ['longest_words', 'decline', 'declined'],
    ] as const) {
      const approval = sample(name);
      await store.insert(approval);
      assert.equal(mirrorAppApproval(approval).status, 201);
      const wire = mockFetch((call) => handlers.decide(
        new Request(call.url, { method: 'POST', headers: call.headers, body: JSON.stringify(call.body) }),
        { params: Promise.resolve({ approvalId: approval.approval_id }) },
      ));
      try {
        const out = await decideMirroredApprovalFromHeaders(headers, approval.approval_id, decision);
        assert.deepEqual([out.status, out.payload.status, out.payload.decided_in], [200, status, 'command_center'], JSON.stringify(out.payload));
      } finally {
        wire.restore();
      }
    }
    assert.deepEqual(ran, ['approved', 'changes_requested']);
  });
}
