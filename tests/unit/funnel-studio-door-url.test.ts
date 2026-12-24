/**
 * F120 / BASEPATH-PAIR-DOOR — the door forwarder keeps a path-carrying app
 * address, as the frame URLs and pair URL already do.
 */
import './_isolated-db';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { getDb } from '../../src/lib/db';
import { funnelStudioPrivateKeyPath, pairFunnelStudio } from '../../src/lib/funnel-studio-pair';
import { POST as doorPost } from '../../src/app/api/funnel-studio/door/route';

const HOST = 'cc.doorurl.test';
const BOX = 'https://cc.doorurl.test';
const APP = 'https://app.example.test/base/';
const TOKEN = 'door-url-test-box-token';

process.env.MC_API_TOKEN = TOKEN;
process.env.CC_PUBLIC_URL = BOX;
process.env.FUNNEL_STUDIO_APP_URL = APP;

function mockFetch(handler: (call: { url: string; body: unknown }) => Response): {
  calls: Array<{ url: string; body: unknown }>;
  restore: () => void;
} {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; body: unknown }> = [];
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
    const call = { url, body };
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

async function pairBox(): Promise<void> {
  const mock = mockFetch((call) => {
    const body = call.body as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        ok: true,
        box: {
          box_id: 'box_doorurl',
          company_id: 'company_doorurl',
          public_key: body.public_key,
          box_address: body.box_address,
          paired_at: '2026-12-23T12:00:00Z',
        },
      }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    );
  });
  try {
    await pairFunnelStudio({ code: 'one-time-code-1234567890' });
    assert.equal(mock.calls[0].url, 'https://app.example.test/base/api/pair');
  } finally {
    mock.restore();
  }
}

beforeEach(() => {
  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  process.env.MC_API_TOKEN = TOKEN;
  process.env.CC_PUBLIC_URL = BOX;
  process.env.FUNNEL_STUDIO_APP_URL = APP;
});

after(() => {
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
});

test('BASEPATH-PAIR-DOOR: a path-carrying app address keeps its path for the forwarded door call', async () => {
  await pairBox();

  const mock = mockFetch(
    () =>
      new Response(JSON.stringify({ ok: true, company_id: 'company_doorurl' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  try {
    const request = new NextRequest(`http://${HOST}/api/funnel-studio/door`, {
      method: 'POST',
      headers: {
        host: HOST,
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        version: 1,
        call: 'read_chat',
        request_key: 'req-door-url-1',
        door: 'claude-nine',
        chat_id: 'chat-1',
      }),
    });
    const res = await doorPost(request);
    assert.equal(res.status, 200);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].url, 'https://app.example.test/base/api/v1/doors');
  } finally {
    mock.restore();
  }
});
