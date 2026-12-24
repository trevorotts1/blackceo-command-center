/**
 * F120 — Command Center: the door forwarder (CC4).
 *
 * Runs on the Node built-in test runner under tsx (node:test + node:assert, no
 * vitest import). Every test drives the real route handler and the real F117
 * pairing/key code against an isolated throwaway DB; the app is always a
 * stand-in fetch, never a live host. The OpenClaw gateway is never called.
 *
 *   F120-A1  a caller without the box's token is refused, before any app call
 *   F120-A2  the forwarded call carries the caller's request key unchanged
 *   F120-A3  the company is never taken from the caller's body
 *   F120-A4  no call that decides an approval can be forwarded
 */
import './_isolated-db';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { getDb } from '../../src/lib/db';
import {
  canonicalJson,
  funnelStudioPrivateKeyPath,
  pairFunnelStudio,
} from '../../src/lib/funnel-studio-pair';
import { requiresBearerForWrite } from '../../src/lib/bearer-required-routes';
import * as doorRoute from '../../src/app/api/funnel-studio/door/route';
import {
  FUNNEL_STUDIO_APP_UNREACHABLE_MESSAGE,
  FUNNEL_STUDIO_DOOR_ROUTE,
  FUNNEL_STUDIO_INTERFACE_CALLS,
} from '../../src/app/api/funnel-studio/door/_contract';

const HOST = 'cc.f120.test';
const APP = 'https://app.f120.test';
const BOX = 'https://cc.f120.test';
const TOKEN = 'f120-test-box-token';
const WRONG = 'not-the-box-token';
const CODE = 'one-time-code-1234567890';
const BOX_ID = 'box_f120';
const COMPANY_ID = 'company_f120';

process.env.MC_API_TOKEN = TOKEN;
process.env.CC_PUBLIC_URL = BOX;
process.env.FUNNEL_STUDIO_APP_URL = APP;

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

async function pairBox(boxId = BOX_ID, companyId = COMPANY_ID): Promise<string> {
  const mock = mockFetch((call) => {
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
  });
  try {
    const pairing = await pairFunnelStudio({ code: CODE });
    return pairing.public_key;
  } finally {
    mock.restore();
  }
}

function req(
  path: string,
  init: {
    bearer?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
    method?: string;
  } = {},
): NextRequest {
  const headers: Record<string, string> = { host: HOST, ...(init.headers ?? {}) };
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined || init.rawBody !== undefined) {
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }
  const body =
    init.rawBody !== undefined
      ? init.rawBody
      : init.body === undefined
        ? undefined
        : JSON.stringify(init.body);
  return new NextRequest(`http://${HOST}${path}`, {
    method: init.method ?? 'POST',
    headers,
    body,
  });
}

async function callDoor(init: {
  bearer?: string | null;
  cookie?: string;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  path?: string;
  handler?: (call: FetchCall) => Response | Promise<Response>;
} = {}) {
  const mock = mockFetch(
    init.handler ??
      ((call) => {
        const body =
          call.body && typeof call.body === 'object' && !Array.isArray(call.body)
            ? (call.body as Record<string, unknown>)
            : {};
        return new Response(
          JSON.stringify({
            ok: true,
            call: body.call,
            request_key: body.request_key,
            door: body.door,
            company_id: COMPANY_ID,
            keeper_running: true,
            notice: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
  );
  try {
    const bearer = init.bearer === undefined ? TOKEN : init.bearer;
    const res = await doorRoute.POST(
      req(init.path ?? FUNNEL_STUDIO_DOOR_ROUTE, {
        bearer: bearer ?? undefined,
        cookie: init.cookie,
        headers: init.headers,
        body: init.body,
        rawBody: init.rawBody,
      }),
    );
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }
    return { res, text, json, calls: mock.calls };
  } finally {
    mock.restore();
  }
}

function startChat(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    call: 'start_chat',
    request_key: 'req-start-1',
    door: 'claude-nine',
    chat_id: null,
    words: 'Build the page for solo owners.',
    page_ref: null,
    ...over,
  };
}

function readChat(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, call: 'read_chat', request_key: 'req-read-1', door: 'claude-nine', chat_id: 'chat-1', ...over };
}

function answerQuestion(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    call: 'answer_question',
    request_key: 'req-answer-1',
    door: 'chat',
    chat_id: 'chat-1',
    question_id: 'q-1',
    answer: 'The first choice',
    choice_index: 0,
    ...over,
  };
}

function ownerLink(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, call: 'owner_link', request_key: 'req-link-1', door: 'claude-nine', ...over };
}

function readEvents(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    call: 'read_events',
    request_key: 'req-events-1',
    door: 'claude-nine',
    after: null,
    run_id: null,
    ...over,
  };
}

function transferExport(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req-transfer-1',
    door: 'chat',
    direction: 'export',
    run_id: 'run-1',
    move_file: null,
    ...over,
  };
}

function moveFile(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    from: 'box',
    to: 'app',
    company_id: COMPANY_ID,
    exported_at: '2026-12-23T12:00:00Z',
    campaigns: [{ run_id: 'run-1', revision: 1 }],
    digest: 'a'.repeat(64),
    ...over,
  };
}

function transferImport(file: Record<string, unknown> = moveFile()): Record<string, unknown> {
  return {
    version: 1,
    call: 'transfer_campaign',
    request_key: 'req-import-1',
    door: 'claude-nine',
    direction: 'import',
    run_id: 'run-1',
    move_file: file,
  };
}

function allSixCalls(): Array<Record<string, unknown>> {
  return [startChat(), readChat(), answerQuestion(), ownerLink(), readEvents(), transferExport(), transferImport()];
}

function independentCanonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${value.map((item) => independentCanonical(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${independentCanonical(record[key])}`)
    .join(',')}}`;
}

function assertSignedForwardedCall(call: FetchCall, publicKeyPem: string, expectedBoxId = BOX_ID): void {
  assert.equal(call.url, `${APP}/api/v1/doors`);
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.get('content-type'), 'application/json');
  assert.equal(call.headers.get('accept'), 'application/json');
  assert.equal(call.headers.get('authorization'), null, 'the box token is never forwarded to the app');
  assert.equal(call.headers.get('cookie'), null);

  const boxId = call.headers.get('x-ufa-door-box');
  const timestamp = call.headers.get('x-ufa-door-time');
  const signature = call.headers.get('x-ufa-door-signature');
  assert.equal(boxId, expectedBoxId, 'the box id comes from the paired row');
  assert.equal(typeof timestamp, 'string');
  assert.equal(typeof signature, 'string');
  assert.match(String(timestamp), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(Math.abs(Date.parse(String(timestamp)) - Date.now()) < 15_000, 'the call time is now');
  const sig = Buffer.from(String(signature), 'base64url');
  assert.equal(sig.length, 64, 'an Ed25519 signature is 64 bytes');
  assert.equal(sig.toString('base64url'), String(signature), 'signature is canonical base64url');

  const signingText = independentCanonical({ box_id: boxId, timestamp, call: call.body });
  assert.equal(signingText, canonicalJson({ box_id: boxId, timestamp, call: call.body }));
  const ok = cryptoVerify(
    null,
    Buffer.from(signingText, 'utf8'),
    createPublicKey(publicKeyPem),
    sig,
  );
  assert.equal(ok, true, 'signature checks against the paired public key over the unchanged call');
}

beforeEach(() => {
  const db = getDb();
  db.prepare('DELETE FROM funnel_studio_pairing').run();
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  process.env.MC_API_TOKEN = TOKEN;
  process.env.CC_PUBLIC_URL = BOX;
  process.env.FUNNEL_STUDIO_APP_URL = APP;
});

after(() => {
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
});

// ---------------------------------------------------------------------------
// F120-A1 — a caller without the box's token is refused.
// ---------------------------------------------------------------------------

test('F120-A1: a caller without the box token is refused and never reaches the app', async () => {
  await pairBox();

  const cases: Array<[string, Parameters<typeof callDoor>[0]]> = [
    ['no credential', { bearer: null, body: startChat() }],
    ['wrong bearer', { bearer: WRONG, body: startChat() }],
    ['owner cookie without the box token', { bearer: null, cookie: 'mc_tenant_session=a-valid-looking-session', body: startChat() }],
    ['non-bearer scheme', { bearer: null, headers: { authorization: 'Basic Zm9vOmJhcg==' }, body: startChat() }],
  ];
  for (const [label, init] of cases) {
    const out = await callDoor(init);
    assert.equal(out.res.status, 401, `${label} is refused`);
    assert.equal(out.json?.refusal, 'box_token_required');
    assert.equal(out.json?.ok, false);
    assert.equal(out.calls.length, 0, `${label} never reaches the app`);
  }

  // A token in the query string is not a bearer and is refused too.
  const mock = mockFetch(() => new Response('{}', { status: 200 }));
  try {
    const res = await doorRoute.POST(
      req(`${FUNNEL_STUDIO_DOOR_ROUTE}?token=${encodeURIComponent(TOKEN)}`, { body: startChat() }),
    );
    assert.equal(res.status, 401);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }

  // Fail closed when the box has no token set at all.
  delete process.env.MC_API_TOKEN;
  try {
    const out = await callDoor({ bearer: TOKEN, body: startChat() });
    assert.equal(out.res.status, 503);
    assert.equal(out.json?.refusal, 'box_token_unavailable');
    assert.equal(out.calls.length, 0);
  } finally {
    process.env.MC_API_TOKEN = TOKEN;
  }

  // The shared middleware list gates the route as bearer-only; reads stay readable.
  assert.equal(requiresBearerForWrite(FUNNEL_STUDIO_DOOR_ROUTE, 'POST'), true);
  assert.equal(requiresBearerForWrite(FUNNEL_STUDIO_DOOR_ROUTE, 'PATCH'), true);
  assert.equal(requiresBearerForWrite(FUNNEL_STUDIO_DOOR_ROUTE, 'DELETE'), true);
  assert.equal(requiresBearerForWrite(FUNNEL_STUDIO_DOOR_ROUTE, 'GET'), false);
  assert.equal(requiresBearerForWrite(FUNNEL_STUDIO_DOOR_ROUTE, 'HEAD'), false);
});

test('F120-A1: the box token reaches the app only as a signature, never as the caller credential', async () => {
  const publicKeyPem = await pairBox();
  const out = await callDoor({
    body: startChat(),
    headers: { authorization: `Bearer ${TOKEN}`, 'x-forwarded-token': TOKEN },
  });
  assert.equal(out.res.status, 200);
  assert.equal(out.calls.length, 1);
  assertSignedForwardedCall(out.calls[0], publicKeyPem);
  const forwardedHeaders = JSON.stringify(Array.from(out.calls[0].headers.entries()));
  assert.equal(forwardedHeaders.includes(TOKEN), false, 'the token itself is never sent on');
});

// ---------------------------------------------------------------------------
// F120-A2 — the forwarded call carries the caller's request key unchanged.
// ---------------------------------------------------------------------------

test('F120-A2: every forwarded call carries the caller request key unchanged and is signed with the paired key', async () => {
  const publicKeyPem = await pairBox();
  const calls = allSixCalls();
  assert.equal(calls.length, 7);

  for (const body of calls) {
    const out = await callDoor({
      body,
      handler: (call) => {
        const seen = call.body as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            ok: true,
            call: seen.call,
            request_key: seen.request_key,
            door: seen.door,
            company_id: COMPANY_ID,
            keeper_running: true,
            notice: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    assert.equal(out.res.status, 200, `${String(body.call)} answered 200`);
    assert.equal(out.calls.length, 1, `${String(body.call)} is forwarded once`);
    const forwarded = out.calls[0];
    assertSignedForwardedCall(forwarded, publicKeyPem);
    assert.deepEqual(forwarded.body, body, 'the forwarded body is the caller body, with nothing added');
    assert.equal((forwarded.body as Record<string, unknown>).request_key, body.request_key);
    assert.equal(Object.keys(forwarded.body as Record<string, unknown>).sort().join(','), Object.keys(body).sort().join(','));
    assert.equal(out.json?.request_key, body.request_key, 'the app answer names the same request key');
  }

  // An app refusal (rate limit) is relayed unchanged: status, body and retry hint.
  const original = JSON.stringify({ ok: false, refusal: 'slow_down', message: 'Slow down' });
  const limited = await callDoor({
    body: readChat(),
    handler: () =>
      new Response(original, {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '7', 'set-cookie': 'ufa_session=nope; Path=/' },
      }),
  });
  assert.equal(limited.res.status, 429);
  assert.equal(limited.text, original);
  assert.equal(limited.res.headers.get('retry-after'), '7');
  assert.equal(limited.res.headers.get('cache-control'), 'no-store');
  assert.equal(limited.res.headers.get('set-cookie'), null, 'no cookie is forwarded');
});

test('the private half never leaves the box on a forwarded call or in any answer', async () => {
  const publicKeyPem = await pairBox();
  const keyFile = funnelStudioPrivateKeyPath();
  const privateKeyPem = fs.readFileSync(keyFile, 'utf8');
  const privateBody = privateKeyPem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '').slice(0, 40);
  assert.ok(privateBody.length >= 40);

  const out = await callDoor({ body: startChat() });
  assert.equal(out.res.status, 200);
  const forwardedText = JSON.stringify({
    url: out.calls[0].url,
    headers: Array.from(out.calls[0].headers.entries()),
    body: out.calls[0].body,
  });
  for (const [label, text] of [
    ['route answer', out.text],
    ['forwarded call', forwardedText],
  ] as const) {
    assert.equal(text.includes('PRIVATE KEY'), false, `${label} holds no private key`);
    assert.equal(text.includes(privateBody), false, `${label} holds no private key material`);
    assert.equal(text.includes(keyFile), false, `${label} does not expose the key path`);
  }
  assert.notEqual(publicKeyPem, privateKeyPem);
});

// ---------------------------------------------------------------------------
// F120-A3 — the company is never taken from the caller's body.
// ---------------------------------------------------------------------------

test('F120-A3: the company is never taken from the caller body, query or headers', async () => {
  const publicKeyPem = await pairBox();

  const forgedCompany = await callDoor({
    body: startChat({ company_id: 'company_evil' }),
  });
  assert.equal(forgedCompany.res.status, 400);
  assert.equal(forgedCompany.json?.refusal, 'door_company_from_pairing');
  assert.equal(forgedCompany.calls.length, 0, 'a body naming a company never reaches the app');

  for (const field of ['client_id', 'company', 'box_id']) {
    const out = await callDoor({ body: startChat({ [field]: 'company_evil' }) });
    assert.equal(out.res.status, 400, `${field} is not part of the frozen call`);
    assert.equal(out.json?.refusal, 'door_call_malformed');
    assert.equal(out.calls.length, 0);
  }

  // Forged headers and query values cannot change the signed box or company.
  const out = await callDoor({
    path: `${FUNNEL_STUDIO_DOOR_ROUTE}?company_id=company_evil&box_id=box_evil`,
    headers: {
      'x-ufa-door-box': 'box_evil',
      'x-ufa-company-id': 'company_evil',
      'x-ufa-box-id': 'box_evil',
    },
    body: startChat(),
    handler: () =>
      new Response(
        JSON.stringify({ ok: true, company_id: 'company_from_pairing', request_key: 'req-start-1' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  assert.equal(out.res.status, 200);
  assert.equal(out.calls.length, 1);
  assertSignedForwardedCall(out.calls[0], publicKeyPem, BOX_ID);
  assert.equal(out.calls[0].url, `${APP}/api/v1/doors`, 'no caller query reaches the app');
  assert.equal('company_id' in (out.calls[0].body as Record<string, unknown>), false);
  assert.equal(out.json?.company_id, 'company_from_pairing', 'the answer is the app pairing company only');

  // A move file carries its own company as data; the forwarder neither takes it
  // nor rewrites it, and an app refusal passes through unchanged.
  const otherCompanyFile = moveFile({ company_id: 'company_other' });
  const importCall = transferImport(otherCompanyFile);
  const refusalBody = JSON.stringify({
    ok: false,
    refusal: 'door_move_file_company',
    message: 'The move file names another company.',
  });
  const importOut = await callDoor({
    body: importCall,
    handler: () =>
      new Response(refusalBody, { status: 403, headers: { 'content-type': 'application/json' } }),
  });
  assert.equal(importOut.res.status, 403);
  assert.equal(importOut.text, refusalBody);
  assert.equal(importOut.calls.length, 1);
  assertSignedForwardedCall(importOut.calls[0], publicKeyPem, BOX_ID);
  assert.deepEqual(importOut.calls[0].body, importCall);
  assert.equal(
    ((importOut.calls[0].body as Record<string, unknown>).move_file as Record<string, unknown>).company_id,
    'company_other',
  );
  assert.equal('company_id' in (importOut.calls[0].body as Record<string, unknown>), false);
});

// ---------------------------------------------------------------------------
// F120-A4 — no call that decides an approval can be forwarded.
// ---------------------------------------------------------------------------

test('F120-A4: no call that decides an approval can be forwarded', async () => {
  const publicKeyPem = await pairBox();
  assert.deepEqual([...FUNNEL_STUDIO_INTERFACE_CALLS], [
    'start_chat',
    'read_chat',
    'answer_question',
    'owner_link',
    'read_events',
    'transfer_campaign',
  ]);
  assert.equal(FUNNEL_STUDIO_INTERFACE_CALLS.some((name) => /approv|decid/i.test(name)), false);

  const forbidden = [
    'decide_approval',
    'approval_decide',
    'approval_decision',
    'approve',
    'reject',
    'publish',
    'approval.decide',
    'decide',
  ];
  for (const name of forbidden) {
    const out = await callDoor({
      body: {
        version: 1,
        call: name,
        request_key: 'req-approval-1',
        door: 'claude-nine',
        approval_id: 'appr-1',
        decision: 'approved',
      },
    });
    assert.equal(out.res.status, 400, `${name} is refused`);
    assert.equal(out.json?.refusal, 'door_call_not_allowed', `${name} is not one of the six`);
    assert.equal(out.calls.length, 0, `${name} is never forwarded`);
  }

  // A valid call name with an approval field smuggled in is malformed, not forwarded.
  const smuggled = await callDoor({
    body: startChat({ approval_id: 'appr-1', decision: 'approved' }),
  });
  assert.equal(smuggled.res.status, 400);
  assert.equal(smuggled.json?.refusal, 'door_call_malformed');
  assert.equal(smuggled.calls.length, 0);

  const smuggledAnswer = await callDoor({
    body: answerQuestion({ decision: 'approved', approval_id: 'appr-1' }),
  });
  assert.equal(smuggledAnswer.res.status, 400);
  assert.equal(smuggledAnswer.json?.refusal, 'door_call_malformed');
  assert.equal(smuggledAnswer.calls.length, 0);

  // The route folder exposes one handler (POST) and no other method route.
  assert.equal(typeof doorRoute.POST, 'function');
  assert.equal('GET' in doorRoute, false);
  assert.equal('PATCH' in doorRoute, false);
  assert.equal('PUT' in doorRoute, false);
  assert.equal('DELETE' in doorRoute, false);

  // The six valid calls still forward; answer_question is a question, not an approval.
  const allowed = await callDoor({ body: answerQuestion() });
  assert.equal(allowed.res.status, 200);
  assert.equal(allowed.calls.length, 1);
  assertSignedForwardedCall(allowed.calls[0], publicKeyPem);
});

// ---------------------------------------------------------------------------
// Failure paths and malformed input.
// ---------------------------------------------------------------------------

test('F115-A2: a call that was sent and lost its answer says so, and one that never left says the app cannot be reached', async () => {
  await pairBox();
  const failed = (cause?: unknown) => new TypeError('fetch failed', { cause });
  const cases: Array<[() => Response, number, string]> = [
    [() => { throw new DOMException('timed out', 'TimeoutError'); }, 504, 'answer_lost'],
    [() => { throw failed({ code: 'UND_ERR_SOCKET' }); }, 504, 'answer_lost'],
    [() => { throw failed({ code: 'ECONNRESET' }); }, 504, 'answer_lost'],
    [() => new Response(new ReadableStream({ start: (c) => c.error(new Error('cut')) }), { status: 200 }), 504, 'answer_lost'],
    [() => { throw failed({ code: 'ECONNREFUSED' }); }, 503, 'app_unreachable'],
    [() => { throw failed({ code: 'UND_ERR_CONNECT_TIMEOUT' }); }, 503, 'app_unreachable'],
  ];
  for (const [handler, status, refusal] of cases) {
    const out = await callDoor({ body: startChat(), handler });
    assert.deepEqual([out.res.status, out.json?.refusal, out.calls.length], [status, refusal, 1]);
  }
});

test('unpaired, missing key and unreachable app refuse cleanly and never resend', async () => {
  const unpaired = await callDoor({ body: startChat() });
  assert.equal(unpaired.res.status, 409);
  assert.equal(unpaired.json?.refusal, 'not_connected');
  assert.equal(unpaired.json?.message, 'not connected');
  assert.equal(unpaired.calls.length, 0);

  await pairBox();
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  const missingKey = await callDoor({ body: startChat() });
  assert.equal(missingKey.res.status, 503);
  assert.equal(missingKey.json?.refusal, 'key_unavailable');
  assert.equal(missingKey.json?.message?.toString().includes('PRIVATE KEY'), false);
  assert.equal(missingKey.calls.length, 0);

  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  await pairBox();
  const unreachable = await callDoor({
    body: startChat(),
    handler: () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(unreachable.res.status, 503);
  assert.equal(unreachable.json?.refusal, 'app_unreachable');
  assert.equal(unreachable.json?.message, FUNNEL_STUDIO_APP_UNREACHABLE_MESSAGE);
  assert.equal(
    unreachable.json?.message,
    'The app cannot be reached right now. Your work is saved there. Try again in a few minutes.',
  );
  assert.equal(unreachable.calls.length, 1, 'one attempt, never a resend');
});

test('malformed bodies are refused before signing; a valid JSON object is required', async () => {
  await pairBox();
  for (const rawBody of ['', '{', '[]', 'null', '"text"', '42']) {
    const out = await callDoor({ rawBody });
    assert.equal(out.res.status, 400, `body ${JSON.stringify(rawBody)} is malformed`);
    assert.equal(out.json?.refusal, 'door_call_malformed');
    assert.equal(out.calls.length, 0);
  }
  const missingName = await callDoor({ body: { version: 1, request_key: 'req-1', door: 'chat' } });
  assert.equal(missingName.res.status, 400);
  assert.equal(missingName.json?.refusal, 'door_call_malformed');
  assert.equal(missingName.calls.length, 0);

  const badVersion = await callDoor({ body: startChat({ version: 2 }) });
  assert.equal(badVersion.res.status, 400);
  assert.equal(badVersion.json?.refusal, 'door_call_malformed');
  assert.equal(badVersion.calls.length, 0);

  const badImport = await callDoor({ body: transferImport(null as unknown as Record<string, unknown>) });
  assert.equal(badImport.res.status, 400);
  assert.equal(badImport.json?.refusal, 'door_call_malformed');
  assert.equal(badImport.calls.length, 0);
});
