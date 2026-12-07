/**
 * DEC6 DONE-B — the receipt in the Command Center, and the end of the circle.
 *
 * Three facts this suite locks:
 *   1. The ONE reader's first rule matches the onboarding reader: a completion
 *      receipt makes the interview COMPLETE even over an explicit false flag,
 *      over a missing state file, and never hides BUILT or BUILDING. The cases
 *      come from the SAME fixture bytes DONE-A added (`receiptCases`), so the
 *      two repositories cannot drift.
 *   2. The circle (DONE-3): a state that records only `buildCompletedAt` must
 *      make /api/interview/gate-status answer "open" (buildCompleted true), and
 *      that answer must equal what the interview page reads from the same
 *      snapshot (`seam.ts` getInterviewGateSnapshot). Page and lock agree, so a
 *      client is never sent back and forth.
 *   3. A receipt counts as finished for the enrollment window (ticket exchange),
 *      while a foreign company's state still never closes this tenant's window.
 *
 * No client names. Fixed fictional identifiers only.
 */
import './_isolated-db';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

const host = 'receipt.example';
const reg = {
  kind: 'self',
  tenantId: 'receipt-tenant',
  companyId: 'receipt-company',
  installationId: 'receipt-install',
  issuer: 'https://receipt-access.example',
  audience: 'receipt-aud',
  subjects: ['owner@example.com'],
};

const workspace = mkdtempSync(join(tmpdir(), 'receipt-circle-'));
const sandboxHome = mkdtempSync(join(tmpdir(), 'receipt-home-'));

Object.assign(process.env, {
  HOME: sandboxHome,
  MC_API_TOKEN: 'receipt-fixture-token',
  MC_INTERVIEW_COOKIE_SECRET: 'receipt-fixture-secret',
  MC_TENANT_SESSION_SECRET: 'receipt-fixture-session',
  MC_CSRF_COOKIE_SECRET: 'receipt-fixture-csrf',
  MC_TENANT_REGISTRY_JSON: JSON.stringify({ [host]: reg }),
  OPENCLAW_WORKSPACE_ROOT: workspace,
  OPENCLAW_ROOT: join(sandboxHome, '.openclaw'),
  OPENCLAW_SKILL23_SCRIPTS: workspace,
  REQUIRE_CF_ACCESS: 'false',
  DEMO_MODE: 'false',
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
});

const statePath = join(workspace, '.workforce-build-state.json');
const receiptPath = join(workspace, 'company-discovery', 'interview-completion-receipt.json');

function writeState(state: unknown): void {
  writeFileSync(statePath, JSON.stringify(state));
}

function writeReceipt(receipt: unknown): void {
  mkdirSync(join(workspace, 'company-discovery'), { recursive: true });
  writeFileSync(receiptPath, JSON.stringify(receipt));
}

function clearReceipt(): void {
  try {
    rmSync(receiptPath);
  } catch {
    /* absent is a case, not an error */
  }
}

function request(path: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`https://${host}${path}`, { headers: { host, ...headers } });
}

interface ReceiptCase {
  name: string;
  expect: string;
  receipt: unknown;
  declared?: boolean;
  gate?: { answers: number; missingRequired: readonly string[] } | null;
  unreadable?: boolean;
  buildState: unknown;
}

const fixture = JSON.parse(
  fs.readFileSync(join(__dirname, '..', 'fixtures', 'interview-status-cases.json'), 'utf-8'),
) as { receiptCases: ReceiptCase[] };

test('[DONE-B] the shared receipt cases decide exactly as the onboarding reader', async () => {
  const { interviewStatus } = await import('../../src/lib/interview/interview-status');
  assert.ok(Array.isArray(fixture.receiptCases) && fixture.receiptCases.length > 0,
    'the fixture must carry the receiptCases block copied from DONE-A');
  for (const entry of fixture.receiptCases) {
    assert.equal(
      interviewStatus(entry.buildState, {
        declared: entry.declared === true,
        gate: entry.gate ?? null,
        unreadable: entry.unreadable === true,
        receipt: entry.receipt,
      }),
      entry.expect,
      entry.name,
    );
  }
});

test('[DONE-B] the circle closes: only buildCompletedAt opens the lock and the page agrees', async () => {
  clearReceipt();
  writeState({ interviewComplete: false, buildCompletedAt: '2026-09-18T00:00:00.000Z' });
  const { signTenantGrant } = await import('../../src/lib/auth/tenant-context');
  const session = await signTenantGrant({
    ...reg,
    host,
    subject: 'operator:owner-uuid',
    purpose: 'session',
    exp: Date.now() / 1000 + 3600,
    nonce: 'receipt-circle-nonce',
  });
  const { GET } = await import('../../src/app/api/interview/gate-status/route');
  const response = await GET(request('/api/interview/gate-status', { cookie: `mc_tenant_session=${session}` }));
  assert.equal(response.status, 200);
  const lock = (await response.json()) as Record<string, unknown>;
  assert.equal(lock.buildCompleted, true, 'a recorded build-completed time opens the dashboard');

  const { getInterviewGateSnapshot } = await import('../../src/lib/interview/seam');
  const page = await getInterviewGateSnapshot();
  assert.equal(page.buildCompleted, true, 'the interview page reads the same completion');
  assert.equal(lock.buildCompleted, page.buildCompleted, 'page and lock agree');
});

test('[DONE-B] a receipt wins over an explicit false in gate-status', async () => {
  writeState({ interviewComplete: false });
  writeReceipt({ version: 1, when: '2026-11-01T12:00:00Z', how: 'web', evidence: {}, qualityVerdict: 'pass', companyName: 'Ridgeway Supply' });
  const { signTenantGrant } = await import('../../src/lib/auth/tenant-context');
  const session = await signTenantGrant({
    ...reg,
    host,
    subject: 'operator:owner-uuid',
    purpose: 'session',
    exp: Date.now() / 1000 + 3600,
    nonce: 'receipt-false-nonce',
  });
  const { GET } = await import('../../src/app/api/interview/gate-status/route');
  const body = (await (await GET(request('/api/interview/gate-status', { cookie: `mc_tenant_session=${session}` }))).json()) as Record<string, unknown>;
  assert.equal(body.interviewComplete, true, 'a receipt outranks an explicit false');
  clearReceipt();
});

test('[DONE-B] a receipt counts as finished for the enrollment window, never for a foreign tenant', async () => {
  const { interviewFinished, enrollmentExpired } = await import('../../src/lib/interview/enrollment-window');
  clearReceipt();
  writeState({ companyId: 'own-company', interviewComplete: false });
  assert.equal(interviewFinished({ companyId: 'own-company', interviewComplete: false }, 'own-company'), false,
    'no receipt, no completion: unchanged');
  writeReceipt({ version: 1, when: '2026-11-01T12:00:00Z', how: 'operator', evidence: {}, qualityVerdict: '', companyName: 'Ridgeway Supply' });
  assert.equal(interviewFinished({ companyId: 'own-company', interviewComplete: false }, 'own-company'), true,
    'a receipt means the interview finished');
  assert.equal(interviewFinished(null, 'own-company'), true,
    'a receipt also survives a missing state file');
  assert.equal(interviewFinished({ companyId: 'someone-else', interviewComplete: false }, 'own-company'), false,
    'a foreign state still says nothing about this tenant');
  assert.equal(enrollmentExpired({ companyId: 'own-company', interviewComplete: false }, 'own-company'), true,
    'the window is closed once finished without a trustworthy timestamp');
  clearReceipt();
});
