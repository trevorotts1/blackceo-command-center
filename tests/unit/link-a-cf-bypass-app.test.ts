/**
 * DEC6 LINK-A — scripts/cloudflare/setup-access-app.sh must create a SECOND,
 * path-scoped Cloudflare Access application for the self-authenticating
 * interview paths, with one "bypass, everyone" policy, and must be idempotent.
 *
 * FAIL-FIRST: on the pre-fix script no bypass application is ever created, so
 * every assertion about it fails. The whole-address application is asserted
 * UNCHANGED — same object after both runs, and never a PUT/DELETE.
 *
 * Proof runs against the existing fake Cloudflare service, copied into
 * tests/fixtures/cloudflare/ (never imported across repositories).
 *
 * Run: node --import tsx --test tests/unit/link-a-cf-bypass-app.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const SUBDOMAIN = 'acme.example.test';
const DEFAULT_PATHS = [
  '/interview',
  '/onboarding',
  '/owner-login',
  '/api/interview',
  '/api/auth',
  '/_next',
  '/api/logo',
  '/favicon.svg',
];

function bashPath(): string {
  try { return execSync('which bash').toString().trim(); } catch { return '/bin/bash'; }
}

function fixtureDir(): string {
  return path.join(process.cwd(), 'tests', 'fixtures', 'cloudflare');
}

function baseFixture(): Record<string, unknown> {
  return {
    account: 'qc-acct',
    token: 'fixture-token',
    zone: { id: 'zone-1', name: 'example.test' },
    apps: [],
    policies: {},
    idps: [{ id: 'otp-1', type: 'onetimepin', name: 'One-time PIN login' }],
  };
}

/** Start the fake service and wait (bounded) for its port file. */
async function startFake(dir: string, fixture: Record<string, unknown> = baseFixture()): Promise<{ url: string; stop(): void }> {
  const fixturePath = path.join(dir, 'fixture.json');
  const logPath = path.join(dir, 'requests.log');
  const portPath = path.join(dir, 'port');
  const statePath = path.join(dir, 'state.json');
  writeFileSync(fixturePath, JSON.stringify(fixture));
  writeFileSync(logPath, '');

  const child = spawn('python3', [
    '-I',
    path.join(fixtureDir(), 'fake-cloudflare-api.py'),
    '--fixture', fixturePath,
    '--log', logPath,
    '--port-file', portPath,
    '--state-out', statePath,
  ], { stdio: 'ignore' });

  const deadline = Date.now() + 10_000;
  while (!existsSync(portPath)) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('fake Cloudflare service did not report a port within 10s');
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const port = readFileSync(portPath, 'utf8').trim();
  return {
    url: `http://127.0.0.1:${port}/client/v4`,
    stop() { child.kill('SIGKILL'); },
  };
}

function runSetup(home: string, apiRoot: string, scriptPath: string, extraEnv: Record<string, string> = {}) {
  const result = spawnSync(bashPath(), [scriptPath, SUBDOMAIN, 'owner@acme.test'], {
    env: {
      ...process.env,
      HOME: home,
      CLOUDFLARE_API_TOKEN: 'fixture-token',
      CLOUDFLARE_ACCOUNT_ID: 'qc-acct',
      CF_API_ROOT: apiRoot,
      ...extraEnv,
    },
    timeout: 30_000,
    encoding: 'utf8',
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function readState(dir: string): any {
  return JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8'));
}

function readLogLines(dir: string): string[] {
  const raw = readFileSync(path.join(dir, 'requests.log'), 'utf8').trim();
  return raw ? raw.split('\n') : [];
}

test('LINK-A: first run creates one bypass application with exactly the listed paths; second run creates nothing; whole-address app unchanged', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'link-a-cf-'));
  const home = path.join(dir, 'home');
  const scriptPath = path.join(process.cwd(), 'scripts', 'cloudflare', 'setup-access-app.sh');
  let fake: { url: string; stop(): void } | undefined;
  try {
    execSync(`mkdir -p "${home}"`);
    fake = await startFake(dir);

    // ---- run 1 -------------------------------------------------------------
    const first = runSetup(home, fake.url, scriptPath);
    assert.equal(first.code, 0, `run 1 must exit 0.\nstderr:\n${first.stderr}`);
    const state1 = readState(dir);

    const apps1: any[] = state1.apps;
    assert.equal(apps1.length, 2, `run 1 must create exactly the whole-address app plus one bypass app, got: ${apps1.map((a) => a.domain).join(', ')}`);

    const whole1 = apps1.find((a) => a.domain === SUBDOMAIN);
    assert.ok(whole1, 'whole-address application must exist for the bare subdomain');

    const bypass1 = apps1.find((a) => a.domain.startsWith(SUBDOMAIN + '/'));
    assert.ok(bypass1, `a path-scoped bypass application must exist (domain starting "${SUBDOMAIN}/")`);
    assert.equal(bypass1.type, 'self_hosted');

    const uris = (bypass1.destinations || []).filter((d: any) => d.type === 'public').map((d: any) => d.uri);
    const wanted = DEFAULT_PATHS.flatMap((p) => [SUBDOMAIN + p, `${SUBDOMAIN}${p}/*`]);
    assert.deepEqual(uris.slice().sort(), wanted.slice().sort(), 'bypass destinations must be exactly each listed path and path/* — nothing more, nothing less');

    const bypassPolicies: any[] = state1.policies[bypass1.id] || [];
    assert.equal(bypassPolicies.length, 1, 'the bypass application carries exactly one policy');
    assert.equal(bypassPolicies[0].decision, 'bypass', 'the policy decision is bypass');
    assert.deepEqual(bypassPolicies[0].include, [{ everyone: {} }], 'the policy includes everyone');

    // The whole-address app must never be PUT/DELETEd by the bypass step. (Its
    // own Allow-policy POST from step 3 is expected; only the app record itself
    // is asserted untouched.)
    const writesToWhole = readLogLines(dir).filter((line) => !line.startsWith('GET ') && line.includes(`/apps/${whole1.id}`) && !line.includes('/policies'));
    assert.deepEqual(writesToWhole, [], 'the whole-address application must not be written to');

    // ---- run 2 -------------------------------------------------------------
    const linesBefore = readLogLines(dir).length;
    const second = runSetup(home, fake.url, scriptPath);
    assert.equal(second.code, 0, `run 2 must exit 0.\nstderr:\n${second.stderr}`);
    const state2 = readState(dir);

    assert.equal(state2.apps.length, 2, 'run 2 must not create another application');

    const secondRunWrites = readLogLines(dir).slice(linesBefore).filter((line) => !line.startsWith('GET '));
    assert.deepEqual(secondRunWrites, [], `run 2 must issue no writes, got: ${secondRunWrites.join(' | ')}`);

    const whole2 = state2.apps.find((a: any) => a.id === whole1.id);
    assert.deepEqual(whole2, whole1, 'the whole-address application is byte-identical across both runs');
  } finally {
    fake?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LINK-A: a pre-existing whole-address host gets NO bypass app on a plain re-run, and exactly one with ACCESS_BYPASS_APPLY=1 (the remediation path)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'link-a-cf-'));
  const home = path.join(dir, 'home');
  const scriptPath = path.join(process.cwd(), 'scripts', 'cloudflare', 'setup-access-app.sh');
  let fake: { url: string; stop(): void } | undefined;
  try {
    execSync(`mkdir -p "${home}"`);
    // Seed the account with the whole-address app an older script provisioned.
    fake = await startFake(dir, {
      ...baseFixture(),
      apps: [{
        id: 'app-legacy', name: `${SUBDOMAIN} Command Center`, domain: SUBDOMAIN,
        type: 'self_hosted', session_duration: '720h', allowed_idps: ['otp-1'],
      }],
      policies: { 'app-legacy': [{ id: 'pol-legacy', name: 'Allowed users', decision: 'allow', include: [{ email: { email: 'owner@acme.test' } }] }] },
    });

    const plain = runSetup(home, fake.url, scriptPath);
    assert.equal(plain.code, 0, `plain re-run must exit 0.\nstderr:\n${plain.stderr}`);
    assert.equal(readState(dir).apps.length, 1, 'a plain re-run of a pre-existing host must not add the bypass application');
    assert.match(plain.stderr, /re-run with ACCESS_BYPASS_APPLY=1/, 'the operator is told how to add it');

    const optIn = runSetup(home, fake.url, scriptPath, { ACCESS_BYPASS_APPLY: '1' });
    assert.equal(optIn.code, 0, `opted-in run must exit 0.\nstderr:\n${optIn.stderr}`);
    const apps = readState(dir).apps;
    assert.equal(apps.length, 2, 'the opted-in run adds exactly one application');
    const bypass = apps.find((a: any) => a.domain.startsWith(SUBDOMAIN + '/'));
    assert.ok(bypass, 'the added application is the path-scoped one');
    assert.equal((readState(dir).policies[bypass.id] || [])[0]?.decision, 'bypass');
    assert.deepEqual(apps.find((a: any) => a.id === 'app-legacy').allowed_idps, ['otp-1'], 'the legacy whole-address app keeps its login methods');
  } finally {
    fake?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
