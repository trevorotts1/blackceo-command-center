/**
 * F117 — Command Center: pairing with Funnel Studio and the 60-second pass.
 *
 * Runs on the Node built-in test runner under tsx (node:test + node:assert, no
 * vitest import). Every test uses the real route handlers and the real pairing
 * library against an isolated throwaway DB; the app is always a stand-in fetch,
 * never a live host, and the OpenClaw gateway is never called.
 */
import './_isolated-db';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Database from 'better-sqlite3';
import { signTenantGrant } from '../../src/lib/auth/tenant-context';
import { getDb, getDbPath } from '../../src/lib/db';
import { migrations } from '../../src/lib/db/migrations';
import { schema } from '../../src/lib/db/schema';
import {
  canonicalJson,
  configuredFunnelStudioAppAddress,
  createFunnelStudioPass,
  FUNNEL_STUDIO_APP_URL_ENV_NAMES,
  funnelStudioPrivateKeyPath,
  ownerIdForIdentity,
} from '../../src/lib/funnel-studio-pair';
import FunnelStudioConnect from '../../src/components/settings/FunnelStudioConnect';
import { GET as pairGet, POST as pairPost } from '../../src/app/api/funnel-studio/pair/route';
import { POST as passPost } from '../../src/app/api/funnel-studio/pass/route';

const HOST = 'cc.f117.test';
const APP = 'https://app.f117.test';
const BOX = 'https://cc.f117.test';
const OWNER = 'owner_f117';
const OWNER_EMAIL = 'owner@f117.test';
const OTHER = 'not_the_owner';
const CODE = 'one-time-code-1234567890';
const T0 = Date.parse('2026-12-23T12:00:00Z');

process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  [HOST]: {
    tenantId: 'tenant-f117',
    companyId: 'default',
    kind: 'self',
    installationId: 'install-f117',
    subjects: [OWNER, OWNER_EMAIL],
  },
});
process.env.MC_TENANT_SESSION_SECRET = 'f117-test-session-secret';
process.env.MC_API_TOKEN = 'f117-test-operator-token';
process.env.CC_PUBLIC_URL = BOX;
process.env.FUNNEL_STUDIO_APP_URL = APP;

function iso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function cookieFor(subject: string): Promise<string> {
  const token = await signTenantGrant({
    purpose: 'session',
    tenantId: 'tenant-f117',
    companyId: 'default',
    subject,
    host: HOST,
    installationId: 'install-f117',
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce: `n-${subject}-${Date.now()}`,
  });
  return `mc_tenant_session=${token}`;
}

function req(
  url: string,
  init: { method?: string; cookie?: string; bearer?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = { host: HOST, 'content-type': 'application/json' };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  return new Request(`http://${HOST}${url}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
  });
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
    const call: FetchCall = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body,
    };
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

function appAcceptingPairing(
  boxId = 'box_from_app',
  companyId = 'company_from_app',
): (call: FetchCall) => Response {
  return (call) => {
    const body = call.body as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        ok: true,
        box: {
          box_id: boxId,
          company_id: companyId,
          public_key: body.public_key,
          box_address: body.box_address,
          paired_at: '2026-12-23T12:00:00Z',
        },
      }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    );
  };
}

async function callPair(init: {
  cookie?: string;
  bearer?: string;
  body?: unknown;
  handler?: (call: FetchCall) => Response | Promise<Response>;
} = {}) {
  const mock = mockFetch(init.handler ?? appAcceptingPairing());
  try {
    const res = await pairPost(
      req('/api/funnel-studio/pair', {
        method: 'POST',
        cookie: init.cookie,
        bearer: init.bearer,
        body: init.body === undefined ? { code: CODE } : init.body,
      }) as never,
    );
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text) as unknown;
      json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    return { res, text, json, calls: mock.calls };
  } finally {
    mock.restore();
  }
}

async function callPass(init: { cookie?: string; bearer?: string; body?: unknown; query?: string } = {}) {
  const res = await passPost(
    req(`/api/funnel-studio/pass${init.query ?? ''}`, {
      method: 'POST',
      cookie: init.cookie,
      bearer: init.bearer,
      body: init.body,
    }) as never,
  );
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(text) as unknown;
    json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  return { res, text, json };
}

async function pairAsOwner(handler?: (call: FetchCall) => Response | Promise<Response>) {
  const cookie = await cookieFor(OWNER);
  return callPair({ cookie, handler });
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

function verifyPassSignature(pass: Record<string, unknown>, publicKeyPem: string): boolean {
  const { signature, ...unsigned } = pass;
  const sig = Buffer.from(String(signature), 'base64url');
  assert.equal(sig.length, 64, 'an Ed25519 signature is 64 bytes');
  assert.equal(sig.toString('base64url'), String(signature), 'signature is canonical base64url');
  return cryptoVerify(
    null,
    Buffer.from(independentCanonical(unsigned), 'utf8'),
    createPublicKey(publicKeyPem),
    sig,
  );
}

function publicKeyFromPairCall(calls: FetchCall[]): string {
  const pairCall = calls.find((call) => call.url === `${APP}/api/pair`);
  assert.ok(pairCall, 'the box called the app pairing endpoint');
  const body = pairCall.body as Record<string, unknown>;
  assert.equal(typeof body.public_key, 'string');
  return body.public_key as string;
}

beforeEach(() => {
  const db = getDb();
  db.prepare('DELETE FROM funnel_studio_pairing').run();
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  process.env.CC_PUBLIC_URL = BOX;
  process.env.FUNNEL_STUDIO_APP_URL = APP;
});

after(() => {
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
});

// ---------------------------------------------------------------------------
// F117-A1 — a caller who is not the signed-in registered owner gets no pass.
// ---------------------------------------------------------------------------

test('F117-A1: only the signed-in registered owner gets a pass', async () => {
  const paired = await pairAsOwner();
  assert.equal(paired.res.status, 201);
  assert.equal(paired.json?.connected, true);

  const anonymous = await callPass();
  assert.equal(anonymous.res.status, 403);
  assert.equal(anonymous.json?.error, 'tenant_identity_required');
  assert.equal(anonymous.json?.signature, undefined);
  assert.equal(anonymous.json?.pass_id, undefined);

  const operatorBearer = await callPass({ bearer: process.env.MC_API_TOKEN });
  assert.equal(operatorBearer.res.status, 403);
  assert.equal(operatorBearer.json?.error, 'owner_required');
  assert.equal(operatorBearer.json?.signature, undefined);

  const strangerCookie = await cookieFor(OTHER);
  const stranger = await callPass({ cookie: strangerCookie });
  assert.equal(stranger.res.status, 403);
  assert.equal(stranger.json?.error, 'owner_required');
  assert.equal(stranger.json?.signature, undefined);

  const ownerCookie = await cookieFor(OWNER);
  const owner = await callPass({ cookie: ownerCookie });
  assert.equal(owner.res.status, 200);
  assert.equal(owner.json?.company_id, 'company_from_app');
  assert.equal(owner.json?.owner_id, OWNER);

  // Pairing itself is the same owner-only door.
  const refusedPair = await callPair({ cookie: strangerCookie });
  assert.equal(refusedPair.res.status, 403);
  assert.equal(refusedPair.json?.error, 'owner_required');
  assert.equal(refusedPair.calls.length, 0, 'a refused caller never reaches the app');
});

// ---------------------------------------------------------------------------
// F117-A2 — the pass names this box's company and owner only; no input changes either.
// ---------------------------------------------------------------------------

test('F117-A2: pass names the paired company and verified owner only, whatever the input says', async () => {
  const paired = await pairAsOwner(appAcceptingPairing('box_pair_1', 'company_pair_1'));
  assert.equal(paired.res.status, 201);
  const publicKeyPem = publicKeyFromPairCall(paired.calls);
  assert.equal(createPublicKey(publicKeyPem).asymmetricKeyType, 'ed25519');

  // The box sends only code, public_key and box_address to the app; no company or owner.
  const sent = (paired.calls[0].body ?? {}) as Record<string, unknown>;
  assert.deepEqual(Object.keys(sent).sort(), ['box_address', 'code', 'public_key']);
  assert.equal(sent.code, CODE);
  assert.equal(sent.box_address, BOX);
  assert.equal(paired.calls[0].method, 'POST');

  const ownerCookie = await cookieFor(OWNER);
  const forgedBody = {
    company_id: 'company_evil',
    owner_id: 'owner_evil',
    box_id: 'box_evil',
    audience: 'https://evil.example',
    app_address: 'https://evil.example',
    box_address: 'https://evil.example',
  };
  const first = await callPass({
    cookie: ownerCookie,
    body: forgedBody,
    query: '?company_id=company_evil&owner_id=owner_evil&box_id=box_evil',
  });
  assert.equal(first.res.status, 200);
  const pass = first.json!;
  assert.deepEqual(Object.keys(pass).sort(), [
    'audience', 'box_id', 'company_id', 'expires_at', 'issued_at', 'owner_id', 'pass_id', 'signature',
  ]);
  assert.equal(pass.company_id, 'company_pair_1');
  assert.equal(pass.box_id, 'box_pair_1');
  assert.equal(pass.owner_id, OWNER);
  assert.equal(pass.audience, APP);
  assert.equal(pass.audience, configuredFunnelStudioAppAddress());
  assert.match(String(pass.pass_id), /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/);
  assert.match(String(pass.issued_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(String(pass.expires_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(Date.parse(String(pass.expires_at)) - Date.parse(String(pass.issued_at)), 60_000);
  assert.equal(verifyPassSignature(pass, publicKeyPem), true, 'signature checks against the paired public key');
  assert.equal(independentCanonical(pass), canonicalJson(pass), 'canonical JSON rule matches the app contract');

  // A different registered owner gets their own opaque owner id, not the forged one.
  const emailCookie = await cookieFor(OWNER_EMAIL);
  const second = await callPass({ cookie: emailCookie, body: { owner_id: OWNER, company_id: 'company_evil' } });
  assert.equal(second.res.status, 200);
  const emailPass = second.json!;
  assert.equal(emailPass.company_id, 'company_pair_1');
  assert.equal(emailPass.owner_id, `owner_${createHash('sha256').update(OWNER_EMAIL).digest('hex').slice(0, 32)}`);
  assert.equal(emailPass.owner_id, ownerIdForIdentity(OWNER_EMAIL));
  assert.equal(String(emailPass.owner_id).includes('@'), false, 'an email address is never placed in a pass');
  assert.notEqual(emailPass.pass_id, pass.pass_id, 'each pass has its own id');
  assert.equal(verifyPassSignature(emailPass, publicKeyPem), true);

  // A fixed clock gives the exact 60-second life the contract requires.
  const fixed = createFunnelStudioPass({ identity: OWNER, nowMs: T0 });
  assert.equal(fixed.issued_at, iso(T0));
  assert.equal(fixed.expires_at, iso(T0 + 60_000));
  assert.equal(verifyPassSignature(fixed, publicKeyPem), true);
});

// ---------------------------------------------------------------------------
// The pass and the pairing answer are given to the paired company only.
// ---------------------------------------------------------------------------

test('the pass and the pairing answer are given to the paired company only', async (t) => {
  const oneCompany = process.env.MC_TENANT_REGISTRY_JSON!;
  const mock = mockFetch((call) => (call.method === 'POST' ? appAcceptingPairing()(call) : new Response('')));
  t.after(() => {
    mock.restore();
    process.env.MC_TENANT_REGISTRY_JSON = oneCompany;
  });
  const other = { tenantId: 'tenant-second', companyId: 'second', installationId: 'install-second' };
  const severalCompanies = JSON.stringify({
    ...JSON.parse(oneCompany),
    'cc.second.test': { ...other, kind: 'self', subjects: ['owner_second'] },
  });
  process.env.MC_TENANT_REGISTRY_JSON = severalCompanies;
  const paired = { host: HOST, cookie: await cookieFor(OWNER) };
  const second = {
    host: 'cc.second.test',
    cookie: `mc_tenant_session=${await signTenantGrant({
      purpose: 'session', ...other, subject: 'owner_second', host: 'cc.second.test', exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'n-second',
    })}`,
  };
  const pass = (asker: typeof paired) =>
    passPost(new Request(`http://${asker.host}/api/funnel-studio/pass`, { method: 'POST', headers: asker }) as never);
  const status = (asker: typeof paired) =>
    pairGet(new Request(`http://${asker.host}/api/funnel-studio/pair`, { headers: asker }) as never);
  const said = async (res: Response) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> });
  const bothOf = async (asker: typeof paired) => [await said(await pass(asker)), await said(await status(asker))];

  // Not connected yet: the same answer for every company.
  process.env.FUNNEL_STUDIO_APP_URL = 'https://several.example.test';
  for (const asker of [paired, second]) {
    assert.deepEqual(await bothOf(asker), [
      { status: 409, json: { error: 'not_connected', message: 'not connected', connected: false } },
      { status: 200, json: { connected: false, app_ready: true } },
    ]);
  }

  assert.equal((await pairPost(req('/api/funnel-studio/pair', { method: 'POST', cookie: paired.cookie, body: { code: CODE } }) as never)).status, 201);
  const refused = Array(2).fill({
    status: 403,
    json: { error: 'move_other_company', message: 'That is not the company this Command Center is connected to the app for.' },
  });
  const connected = {
    connected: true, box_id: 'box_from_app', company_id: 'company_from_app', app_address: 'https://several.example.test',
    box_address: BOX, paired_at: '2026-12-23T12:00:00Z', app_ready: true,
  };
  for (const registry of [oneCompany, severalCompanies]) {
    process.env.MC_TENANT_REGISTRY_JSON = registry;
    const [passed, state] = await bothOf(paired);
    assert.deepEqual(
      [passed.status, passed.json.company_id, passed.json.box_id, passed.json.owner_id, passed.json.audience],
      [200, 'company_from_app', 'box_from_app', OWNER, 'https://several.example.test'],
    );
    assert.deepEqual(state, { status: 200, json: connected });
  }
  assert.deepEqual(await bothOf(second), refused);

  // A connection that can not be read answers as a failure, to every company.
  getDb().exec('ALTER TABLE funnel_studio_pairing RENAME TO pairing_away');
  try {
    for (const asker of [paired, second]) {
      assert.deepEqual(await said(await pass(asker)), { status: 500, json: { error: 'pass_failed', message: 'A pass could not be made.' } });
      await assert.rejects(status(asker), /funnel_studio_pairing/);
    }
  } finally {
    getDb().exec('ALTER TABLE pairing_away RENAME TO funnel_studio_pairing');
  }
});

// ---------------------------------------------------------------------------
// F117-A3 — the private half is never returned, logged or written to the database.
// ---------------------------------------------------------------------------

test('F117-A3: the private half is never returned by a route, logged or written to the database', async () => {
  const logs: string[] = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info,
    debug: console.debug,
  };
  const capture = (...args: unknown[]) => {
    logs.push(
      args
        .map((arg) => {
          if (typeof arg === 'string') return arg;
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        })
        .join(' '),
    );
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  console.info = capture;
  console.debug = capture;

  let paired: Awaited<ReturnType<typeof pairAsOwner>> | null = null;
  let statusText = '';
  let statusJson: Record<string, unknown> | null = null;
  let ownerCookie = '';
  try {
    paired = await pairAsOwner();
    ownerCookie = await cookieFor(OWNER);
    const statusRes = await pairGet(req('/api/funnel-studio/pair', { cookie: ownerCookie }) as never);
    statusText = await statusRes.text();
    statusJson = JSON.parse(statusText) as Record<string, unknown>;
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    console.info = original.info;
    console.debug = original.debug;
  }

  assert.ok(paired, 'the pair call returned a result');
  assert.equal(paired.res.status, 201);
  const publicKeyPem = publicKeyFromPairCall(paired.calls);
  const keyFile = funnelStudioPrivateKeyPath();
  const stat = fs.statSync(keyFile);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.mode & 0o077, 0, 'private key file is readable only by its own process');
  const privateKeyPem = fs.readFileSync(keyFile, 'utf8');
  assert.match(privateKeyPem, /^-----BEGIN PRIVATE KEY-----/);
  assert.notEqual(privateKeyPem, publicKeyPem);
  const privateBody = privateKeyPem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '').slice(0, 40);
  assert.ok(privateBody.length >= 40);

  // The pass call also never returns or logs the private half.
  const passRes = await callPass({ cookie: ownerCookie });
  assert.equal(passRes.res.status, 200);

  for (const [label, text] of [
    ['pair answer', paired.text],
    ['pair status answer', statusText],
    ['pass answer', passRes.text],
    ['console output', logs.join('\n')],
  ] as const) {
    assert.equal(text.includes('PRIVATE KEY'), false, `${label} holds no private key`);
    assert.equal(text.includes(privateBody), false, `${label} holds no private key material`);
    assert.equal(text.includes(keyFile), false, `${label} does not expose the private key path`);
  }
  assert.equal('private_key' in (paired.json ?? {}), false);
  assert.equal('privateKey' in (paired.json ?? {}), false);
  assert.equal('private_key' in (statusJson ?? {}), false);

  // No private-key column and no private key value anywhere in SQLite.
  const db = getDb();
  const columns = (db.prepare('PRAGMA table_info(funnel_studio_pairing)').all() as { name: string }[]).map((c) => c.name);
  assert.equal(columns.some((name) => /private|secret|key_file/i.test(name)), false);
  assert.deepEqual(columns.sort(), [
    'app_address', 'box_address', 'box_id', 'company_id', 'created_at', 'id', 'paired_at', 'public_key', 'updated_at',
  ]);
  const row = db.prepare('SELECT * FROM funnel_studio_pairing WHERE id = 1').get() as Record<string, unknown>;
  const rowText = JSON.stringify(row);
  assert.equal(rowText.includes('PRIVATE KEY'), false);
  assert.equal(rowText.includes(privateBody), false);
  assert.equal(row.public_key, publicKeyPem);
  const dbPath = getDbPath();
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!fs.existsSync(file)) continue;
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.includes(Buffer.from('PRIVATE KEY')), false, `${file} holds no private key`);
    assert.equal(bytes.includes(Buffer.from(privateBody)), false, `${file} holds no private key material`);
  }
});

// ---------------------------------------------------------------------------
// F117-A4 — unpaired: the pass route says "not connected"; nothing else changes.
// ---------------------------------------------------------------------------

test('F117-A4: unpaired, the pass route says "not connected" and the rest of Command Center is unchanged', async () => {
  const db = getDb();
  const tablesBefore = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  const workspacesBefore = db.prepare('SELECT COUNT(*) AS n FROM workspaces').get();
  const ownerCookie = await cookieFor(OWNER);

  const pass = await callPass({ cookie: ownerCookie, body: { company_id: 'company_evil', owner_id: 'owner_evil' } });
  assert.equal(pass.res.status, 409);
  assert.equal(pass.json?.error, 'not_connected');
  assert.equal(pass.json?.message, 'not connected');
  assert.equal(pass.json?.connected, false);
  assert.equal(pass.json?.signature, undefined);
  assert.equal(pass.json?.company_id, undefined);

  const status = await pairGet(req('/api/funnel-studio/pair', { cookie: ownerCookie }) as never);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { connected: false });

  const tablesAfter = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  assert.deepEqual(tablesAfter, tablesBefore, 'no table is added or removed');
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM workspaces').get(), workspacesBefore);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM funnel_studio_pairing').get() as { n: number }).n, 0);
  assert.equal(fs.existsSync(funnelStudioPrivateKeyPath()), false, 'unpaired leaves no key file behind');
});

// ---------------------------------------------------------------------------
// F117-A5 — with the OpenClaw gateway address unreachable, pairing and the pass work.
// ---------------------------------------------------------------------------

test('F117-A5: with the OpenClaw gateway unreachable, pairing and the pass still work', async () => {
  const savedUrl = process.env.OPENCLAW_GATEWAY_URL;
  const savedToken = process.env.OPENCLAW_GATEWAY_TOKEN;
  process.env.OPENCLAW_GATEWAY_URL = 'ws://127.0.0.1:1';
  process.env.OPENCLAW_GATEWAY_TOKEN = 'unused-test-gateway-token';
  try {
    const paired = await pairAsOwner((call) => {
      assert.equal(call.url, `${APP}/api/pair`, 'the only outgoing call is to the app pairing endpoint');
      return appAcceptingPairing()(call);
    });
    assert.equal(paired.res.status, 201);
    assert.equal(paired.calls.length, 1, 'no gateway or other outside call is made while pairing');

    const ownerCookie = await cookieFor(OWNER);
    const pass = await callPass({ cookie: ownerCookie });
    assert.equal(pass.res.status, 200);
    assert.equal(pass.json?.company_id, 'company_from_app');
    assert.equal(verifyPassSignature(pass.json!, publicKeyFromPairCall(paired.calls)), true);
  } finally {
    if (savedUrl === undefined) delete process.env.OPENCLAW_GATEWAY_URL;
    else process.env.OPENCLAW_GATEWAY_URL = savedUrl;
    if (savedToken === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
    else process.env.OPENCLAW_GATEWAY_TOKEN = savedToken;
  }
});

// ---------------------------------------------------------------------------
// Pairing refusals, key hygiene and the additive migration.
// ---------------------------------------------------------------------------

test('app refusals and an unreachable app leave this box unpaired and write no key', async () => {
  const ownerCookie = await cookieFor(OWNER);

  const refused = await callPair({
    cookie: ownerCookie,
    handler: () =>
      new Response(
        JSON.stringify({ ok: false, refusal: 'pairing_code_used', message: 'This pairing code has already been used.' }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
  });
  assert.equal(refused.res.status, 409);
  assert.equal(refused.json?.error, 'pairing_code_used');
  assert.equal(refused.json?.message, 'This pairing code has already been used.');
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM funnel_studio_pairing').get() as { n: number }).n, 0);
  assert.equal(fs.existsSync(funnelStudioPrivateKeyPath()), false);

  const unreachable = await callPair({
    cookie: ownerCookie,
    handler: () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(unreachable.res.status, 503);
  assert.equal(unreachable.json?.error, 'app_unreachable');
  assert.equal(fs.existsSync(funnelStudioPrivateKeyPath()), false);

  const invalid = await callPair({ cookie: ownerCookie, body: { code: 'x' } });
  assert.equal(invalid.res.status, 400);
  assert.equal(invalid.json?.error, 'invalid_code');
  assert.equal(invalid.calls.length, 0, 'a bad code never reaches the app');
});

test('a missing or mismatched private key refuses the pass instead of signing', async () => {
  const paired = await pairAsOwner();
  assert.equal(paired.res.status, 201);
  const ownerCookie = await cookieFor(OWNER);
  const keyFile = funnelStudioPrivateKeyPath();

  fs.rmSync(keyFile, { force: true });
  const missing = await callPass({ cookie: ownerCookie });
  assert.equal(missing.res.status, 503);
  assert.equal(missing.json?.error, 'key_unavailable');
  assert.equal(missing.json?.signature, undefined);

  const replacement = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  fs.writeFileSync(keyFile, replacement, { mode: 0o600 });
  const mismatched = await callPass({ cookie: ownerCookie });
  assert.equal(mismatched.res.status, 503);
  assert.equal(mismatched.json?.error, 'key_unavailable');
  assert.equal(mismatched.json?.signature, undefined);
});

test('S2: a path-carrying app address keeps its path for pairing and the pass audience', async () => {
  process.env.FUNNEL_STUDIO_APP_URL = 'https://app.example.test/base/';
  const paired = await pairAsOwner();
  assert.equal(paired.res.status, 201);
  assert.deepEqual(paired.calls.map((call) => call.url), ['https://app.example.test/base/api/pair']);
  const ownerCookie = await cookieFor(OWNER);
  const pass = await callPass({ cookie: ownerCookie });
  assert.equal(pass.res.status, 200);
  assert.equal(pass.json?.audience, 'https://app.example.test/base');
});

test('DOOR: app_ready only when the app has an address and answers; an unpaired box is sent to its campaign view', async () => {
  const cookie = await cookieFor(OWNER);
  const read = async (answer: () => Response) => {
    const mock = mockFetch(answer);
    try {
      const res = await pairGet(req('/api/funnel-studio/pair', { cookie }) as never);
      return { body: await res.json(), calls: mock.calls.length };
    } finally {
      mock.restore();
    }
  };
  process.env.FUNNEL_STUDIO_APP_URL = 'off';
  assert.deepEqual(await read(() => new Response('')), { body: { connected: false }, calls: 0 });
  process.env.FUNNEL_STUDIO_APP_URL = 'https://door.example.test';
  assert.deepEqual((await read(() => new Response('', { status: 404 }))).body, { connected: false });
  assert.deepEqual((await read(() => { throw new TypeError('fetch failed'); })).body, { connected: false });
  assert.deepEqual((await read(() => new Response(''))).body, { connected: false, app_ready: true });

  const { default: FunnelStudioPage } = await import('../../src/app/funnel-studio/page');
  for (const [campaign, to] of [['run:7', '/funnel-runs/run%3A7'], ['//evil.test', '/funnel-runs'], [undefined, '/funnel-runs']] as const) {
    await assert.rejects(
      FunnelStudioPage({ searchParams: Promise.resolve({ campaign }) }),
      (err: { digest?: string }) => err.digest?.split(';')[2] === to,
    );
  }
});

test('LIVE: a box with no address of its own uses the live app, and shows it only when it answers', async () => {
  for (const name of FUNNEL_STUDIO_APP_URL_ENV_NAMES) delete process.env[name];
  assert.equal(configuredFunnelStudioAppAddress(), 'https://funnel-studio-live.vercel.app');

  const cookie = await cookieFor(OWNER);
  for (const [status, body] of [[404, { connected: false }], [200, { connected: false, app_ready: true }]] as const) {
    const mock = mockFetch(() => new Response('', { status }));
    try {
      const res = await pairGet(req('/api/funnel-studio/pair', { cookie }) as never);
      assert.deepEqual(await res.json(), body);
      assert.deepEqual(mock.calls.map((call) => call.url), ['https://funnel-studio-live.vercel.app/embed']);
    } finally {
      mock.restore();
    }
  }

  process.env.FUNNEL_STUDIO_APP_URL = 'off';
  assert.equal(configuredFunnelStudioAppAddress(), null);
});

test('migration 196 is additive, idempotent, single-row and holds no private key column', () => {
  assert.match(schema, /CREATE TABLE IF NOT EXISTS funnel_studio_pairing/);
  const migration = migrations.find((candidate) => candidate.name === 'funnel_studio_pairing');
  assert.ok(migration, 'the F117 migration is registered');
  assert.match(migration!.id, /^\d+$/, 'the migration carries a numeric placeholder id');

  const db = new Database(':memory:');
  try {
    migration!.up(db);
    assert.doesNotThrow(() => migration!.up(db), 'running the migration twice is a no-op');
    const columns = (db.prepare('PRAGMA table_info(funnel_studio_pairing)').all() as { name: string }[]).map((c) => c.name);
    assert.equal(columns.some((name) => /private|secret/i.test(name)), false);
    const insert = db.prepare(`INSERT INTO funnel_studio_pairing
      (id, box_id, company_id, app_address, box_address, public_key, paired_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    insert.run(1, 'box_1', 'company_1', APP, BOX, '-----BEGIN PUBLIC KEY-----\nstandin\n-----END PUBLIC KEY-----', iso(T0));
    assert.throws(() => insert.run(2, 'box_2', 'company_2', APP, BOX, 'key', iso(T0)), /CONSTRAINT|PRIMARY KEY|CHECK/i);
    assert.throws(() => insert.run(1, 'box_2', 'company_2', APP, BOX, 'key', iso(T0)), /CONSTRAINT|PRIMARY KEY/i);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM funnel_studio_pairing').get() as { n: number }).n, 1);
  } finally {
    db.close();
  }
});

test('the Settings panel offers the one-time code under Connect Funnel Studio', () => {
  const unpaired = renderToStaticMarkup(
    React.createElement(FunnelStudioConnect, { initialStatus: { connected: false } }),
  );
  assert.match(unpaired, /Connect Funnel Studio/);
  assert.match(unpaired, /One-time code/);
  assert.match(unpaired, /funnel-studio-pairing-code/);

  const connected = renderToStaticMarkup(
    React.createElement(FunnelStudioConnect, {
      initialStatus: { connected: true, app_address: APP, box_id: 'box_1', company_id: 'company_1' },
    }),
  );
  assert.match(connected, /Connected to Funnel Studio/);
  assert.equal(connected.includes('One-time code'), false);
  assert.equal(connected.includes('PRIVATE KEY'), false);
});
