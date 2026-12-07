/**
 * LINK-E — the form needs only what a form needs.
 *
 * The defect this pins: issuance refused a ticket whenever readiness was not
 * fully green, so a box whose persona catalog or interviewer model was not
 * provisioned yet could not deliver the interview link at all — the client's
 * first step waited on runtime setup that is not the form's business.
 *
 * The contract now: `/api/auth/interview-ready` reports `formReady` — true
 * when only the form's own prerequisites hold (address registered to this
 * installation, a signing secret present, state file readable and writable,
 * the three local interview scripts present, public address set). `ready` and
 * `missing` are unchanged for every older sender. `invitation.ts` issues the
 * ticket when `formReady` is true and the interview is not complete; an older
 * readiness body without `formReady` never issues.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const host = 'form-ready.example';
const token = 'form-ready-api-token';
const laneRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'form-ready-'));
const workspace = path.join(laneRoot, 'workspace');
const companyRoot = path.join(laneRoot, 'company');
const runtimeRoot = path.join(laneRoot, 'runtime');
const stubScripts = path.join(laneRoot, 'stub-scripts');
const statePath = path.join(workspace, '.workforce-build-state.json');
const catalogPath = path.join(companyRoot, 'catalog.json');
const configPath = path.join(runtimeRoot, 'openclaw.json');

const identity = { tenantId: 'form-ready-tenant', companyId: 'form-ready-company', installationId: 'form-ready-install' };
const registered = {
  ...identity, kind: 'self',
  issuer: 'https://form-ready-access.example', audience: 'form-ready-audience', subjects: ['owner@form-ready.example'],
};

const fresh = () => ({ ...identity, interviewComplete: false, buildType: 'legacy', buildId: 'form-ready-build' });
const writeState = (state: unknown) => fs.writeFileSync(statePath, JSON.stringify(state));
const writeConfig = (entries: unknown) => fs.writeFileSync(configPath, JSON.stringify({ agents: { entries } }));

const readyReq = () => new NextRequest(`https://${host}/api/auth/interview-ready`, {
  headers: { host, authorization: `Bearer ${token}` },
});
const inviteReq = () => new NextRequest(`https://${host}/api/auth/interview-invitation`, {
  method: 'POST', headers: { host, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ recipientHash: 'a'.repeat(64) }),
});

let GET: typeof import('../../src/app/api/auth/interview-ready/route')['GET'];
let POST: typeof import('../../src/app/api/auth/interview-invitation/route')['POST'];

test.before(async () => {
  for (const dir of [workspace, companyRoot, stubScripts, path.join(runtimeRoot, 'agents', 'main', 'agent')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(companyRoot, 'company-config.json'), JSON.stringify({ companyId: identity.companyId, companySlug: identity.companyId }));
  for (const file of ['update-interview-state.sh', 'record-dept-decision.sh', 'list-canonical-departments.py']) {
    fs.writeFileSync(path.join(stubScripts, file), '# fixture\n');
  }
  Object.assign(process.env, {
    OPENCLAW_WORKSPACE_ROOT: workspace, OPENCLAW_SKILL23_SCRIPTS: stubScripts, OPENCLAW_ROOT: runtimeRoot,
    OPENCLAW_GATEWAY_URL: 'ws://127.0.0.1:1', MC_API_TOKEN: token,
    MC_COMPANY_ID: identity.companyId, MC_INSTALLATION_ID: identity.installationId,
    MC_TENANT_PUBLIC_URL: `https://${host}`,
    DISABLE_CRON: '1', DISABLE_BRIDGE_BOOTSTRAP: '1',
  });
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({ [host]: registered });
  process.env.MC_PERSONA_COMPANY_CONTEXTS_JSON = JSON.stringify({ [identity.companyId]: {
    companyRoot, companyConfig: path.join(companyRoot, 'company-config.json'),
    companySlug: identity.companyId, personaCatalog: catalogPath,
  } });
  writeState(fresh());
  const { getDb, run } = await import('../../src/lib/db');
  getDb();
  run("INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)", [identity.companyId, 'Form Ready Fixture', identity.companyId]);
  run("INSERT OR IGNORE INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)", [randomUUID(), 'General Task', 'general-task', identity.companyId]);
  ({ GET } = await import('../../src/app/api/auth/interview-ready/route'));
  ({ POST } = await import('../../src/app/api/auth/interview-invitation/route'));
});

test.beforeEach(() => {
  writeState(fresh());
  // Default runtime: interviewer model present, catalog present — both green.
  writeConfig({ main: { workspace, model: 'fixture/model' } });
  fs.writeFileSync(catalogPath, JSON.stringify({ personas: { canonical: { name: 'Canonical Fixture' } } }));
  process.env.MC_API_TOKEN = token;
  process.env.MC_INSTALLATION_ID = identity.installationId;
  process.env.MC_TENANT_PUBLIC_URL = `https://${host}`;
});

test('formReady true, ready false, and a ticket is issued when catalog and interviewer model are missing', async () => {
  fs.rmSync(catalogPath, { force: true });              // persona catalog missing
  writeConfig({ main: { workspace } });                  // interviewer model missing
  const response = await GET(readyReq());
  const body = await response.json();
  assert.equal(body.formReady, true, JSON.stringify(body));
  assert.equal(body.ready, false, JSON.stringify(body));
  assert.equal(response.status, 503, 'ready/missing keep their old contract for older senders');
  assert.ok(body.missing.includes('interviewer_runtime_configuration'), JSON.stringify(body.missing));
  assert.ok(body.missing.some((m: string) => m === 'canonical_persona_catalog' || m === 'persona_company_context_or_catalog'), JSON.stringify(body.missing));
  const issued = await POST(inviteReq());
  const ticket = await issued.json();
  assert.equal(issued.status, 200, JSON.stringify(ticket));
  assert.equal(ticket.protocol, 'interview-invitation.v1');
  assert.ok(String(ticket.url).startsWith(`https://${host}/interview?enroll=`), JSON.stringify(ticket));
});

test('ready and missing stay green when the form and the runtime are both complete', async () => {
  const response = await GET(readyReq());
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ready, true);
  assert.equal(body.formReady, true);
  assert.deepEqual(body.missing, []);
  for (const key of ['state', 'localInterviewPrerequisites', 'enrollment', 'signingSecretConfigured', 'providerLiveness', 'runtimeReady', 'invitationIssuable']) {
    assert.ok(key in body.capabilities, `capability ${key} preserved`);
  }
});

test('formReady is false for each form prerequisite on its own, without touching ready semantics', async () => {
  const savedInstall = process.env.MC_INSTALLATION_ID;
  const savedOrigin = process.env.MC_TENANT_PUBLIC_URL;
  const departmentScript = path.join(stubScripts, 'list-canonical-departments.py');
  try {
    // No signing secret: bearer auth IS the signing secret, so with none the
    // endpoint refuses before any receipt exists (403 operator_required).
    // `formReady`'s secret clause is defense-in-depth below that wall; the
    // assertable truth here is the refusal, not a phantom formReady:false.
    const savedEnv = {
      registry: process.env.MC_TENANT_REGISTRY_JSON, origin: process.env.MC_TENANT_PUBLIC_URL,
      api: process.env.MC_API_TOKEN, session: process.env.MC_TENANT_SESSION_SECRET,
      cookie: process.env.MC_INTERVIEW_COOKIE_SECRET,
    };
    try {
      delete process.env.MC_TENANT_SESSION_SECRET;
      delete process.env.MC_INTERVIEW_COOKIE_SECRET;
      delete process.env.MC_API_TOKEN;
      const refused = await GET(readyReq());
      assert.equal(refused.status, 403, 'no signing secret also means no operator identity');
      const wall = await refused.json();
      assert.equal(wall.ready, false);
      assert.equal(wall.formReady, undefined, 'no receipt exists to claim formReady');
    } finally {
      const restore = (key: string, value: string | undefined) => {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      };
      restore('MC_TENANT_REGISTRY_JSON', savedEnv.registry);
      restore('MC_TENANT_PUBLIC_URL', savedEnv.origin);
      restore('MC_API_TOKEN', savedEnv.api);
      restore('MC_TENANT_SESSION_SECRET', savedEnv.session);
      restore('MC_INTERVIEW_COOKIE_SECRET', savedEnv.cookie);
    }

    process.env.MC_INSTALLATION_ID = 'someone-else-install';
    let body = await (await GET(readyReq())).json();
    assert.equal(body.formReady, false, 'address not registered to this installation');
    process.env.MC_INSTALLATION_ID = savedInstall;

    // The address clause mirrors issuance: production requires the configured
    // public origin (non-production falls back to the request URL).
    const savedNodeEnv = process.env.NODE_ENV;
    delete process.env.MC_TENANT_PUBLIC_URL;
    process.env.NODE_ENV = 'production';
    try {
      body = await (await GET(readyReq())).json();
      assert.equal(body.formReady, false, 'public address unset in production');
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
      process.env.MC_TENANT_PUBLIC_URL = savedOrigin;
    }

    fs.renameSync(departmentScript, `${departmentScript}.bak`);
    body = await (await GET(readyReq())).json();
    assert.equal(body.formReady, false, 'a local interview script is missing');
    fs.renameSync(`${departmentScript}.bak`, departmentScript);

    fs.chmodSync(workspace, 0o500);
    try {
      body = await (await GET(readyReq())).json();
      assert.equal(body.formReady, false, 'state file is not writable');
    } finally {
      fs.chmodSync(workspace, 0o700);
    }

    body = await (await GET(readyReq())).json();
    assert.equal(body.formReady, true, 'form is ready again once every prerequisite is restored');
  } finally {
    process.env.MC_INSTALLATION_ID = savedInstall;
    process.env.MC_TENANT_PUBLIC_URL = savedOrigin;
    fs.chmodSync(workspace, 0o700);
    if (fs.existsSync(`${departmentScript}.bak`)) fs.renameSync(`${departmentScript}.bak`, departmentScript);
  }
});

test('a finished interview still closes issuance, even with the form ready', async () => {
  writeState({ ...fresh(), interviewComplete: true });
  const body = await (await GET(readyReq())).json();
  assert.equal(body.formReady, true);
  assert.equal(body.interviewComplete, true);
  const refused = await POST(inviteReq());
  assert.equal(refused.status, 409, JSON.stringify(await refused.clone().json()));
  assert.equal((await refused.json()).error, 'interview_not_ready');
});
