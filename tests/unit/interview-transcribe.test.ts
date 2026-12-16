/**
 * Interview mic: POST /api/interview/transcribe forwards the owner's recording
 * to the n8n voice door with the box's secret added server side, and only the
 * text (or a short error code) comes back. A stubbed fetch stands in for n8n;
 * HOME points at an empty folder so the real OpenClaw secret stores on the
 * machine running the suite are never read.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { getDb, run } from '../../src/lib/db';

const fakeHome = path.join(process.env.CC_TEST_FIXTURE_ROOT!, 'home-transcribe');
fs.mkdirSync(fakeHome, { recursive: true });
process.env.HOME = fakeHome;
delete process.env.OPENCLAW_PROJECT_DIR;
delete process.env.INTERVIEW_STT_URL;

process.env.MC_API_TOKEN = 'fixture-api-token';
process.env.MC_INTERVIEW_COOKIE_SECRET = 'fixture-cookie-key';
process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  'self.example': {
    tenantId: 'operator',
    companyId: 'company-self',
    kind: 'self',
    installationId: 'install-self',
  },
});

const SECRET = 'fixture-voice-secret-value';
const N8N_URL = 'https://main.blackceoautomations.com/webhook/box-voice-transcribe';

getDb();
run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [
  'company-self',
  'company-self',
  'company-self',
]);

function transcribeRequest(bytes: number, host = 'self.example'): NextRequest {
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(bytes).fill(7)], { type: 'audio/webm' }), 'answer.webm');
  return new NextRequest(`https://${host}/api/interview/transcribe`, {
    method: 'POST',
    headers: { host, authorization: 'Bearer fixture-api-token' },
    body: form,
  });
}

type Call = { url: string; init: RequestInit };

async function withFetch(
  reply: (call: Call) => Response | Promise<Response>,
  body: (calls: Call[]) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  try {
    await body(calls);
  } finally {
    globalThis.fetch = original;
  }
}

async function route() {
  return (await import('../../src/app/api/interview/transcribe/route')).POST;
}

function assertNoLeak(text: string) {
  assert.ok(!text.includes(SECRET), 'the secret never reaches the browser');
  assert.ok(!text.includes('blackceoautomations'), 'the n8n address never reaches the browser');
}

test('the recording goes to n8n as multipart with the secret header and the text comes back', async () => {
  process.env.RESCUE_RANGERS_WEBHOOK_SECRET = SECRET;
  const POST = await route();
  await withFetch(
    () => Response.json({ text: ' Hello this is a test ' }),
    async (calls) => {
      const res = await POST(transcribeRequest(2048));
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(text), { ok: true, text: 'Hello this is a test' });
      assertNoLeak(text);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, N8N_URL);
      assert.equal((calls[0].init.headers as Record<string, string>)['X-Rescue-Secret'], SECRET);
      const sent = calls[0].init.body as FormData;
      assert.ok(sent instanceof FormData);
      const file = sent.get('audio') as File;
      assert.equal(file.size, 2048);
    },
  );
});

for (const [label, reply] of [
  ['an upstream 503', () => Response.json({ error: 'transcription_unavailable' }, { status: 503 })],
  ['an upstream 403', () => Response.json({ error: 'unauthorized' }, { status: 403 })],
  ['a network error', () => {
    throw new TypeError(`fetch failed ${N8N_URL} ${SECRET}`);
  }],
  ['a timeout', () => {
    throw new DOMException('The operation timed out.', 'TimeoutError');
  }],
] as const) {
  test(`${label} becomes voice_unavailable with no upstream detail`, async () => {
    process.env.RESCUE_RANGERS_WEBHOOK_SECRET = SECRET;
    const POST = await route();
    await withFetch(reply, async () => {
      const res = await POST(transcribeRequest(2048));
      const text = await res.text();
      assert.equal(res.status, 503);
      assert.deepEqual(JSON.parse(text), { ok: false, error: 'voice_unavailable' });
      assertNoLeak(text);
    });
  });
}

test('nothing heard (n8n 422) becomes no_speech', async () => {
  process.env.RESCUE_RANGERS_WEBHOOK_SECRET = SECRET;
  const POST = await route();
  await withFetch(
    () => Response.json({ error: 'no_usable_speech' }, { status: 422 }),
    async () => {
      const res = await POST(transcribeRequest(2048));
      assert.equal(res.status, 422);
      assert.deepEqual(await res.json(), { ok: false, error: 'no_speech' });
    },
  );
});

test('a 9 MiB recording is refused before any call to n8n', async () => {
  process.env.RESCUE_RANGERS_WEBHOOK_SECRET = SECRET;
  const POST = await route();
  await withFetch(
    () => Response.json({ text: 'never' }),
    async (calls) => {
      const res = await POST(transcribeRequest(9 * 1024 * 1024));
      assert.equal(res.status, 413);
      assert.deepEqual(await res.json(), { ok: false, error: 'too_long' });
      assert.equal(calls.length, 0);
    },
  );
});

test('no secret on the box -> voice_not_set_up and no call to n8n', async () => {
  delete process.env.RESCUE_RANGERS_WEBHOOK_SECRET;
  const POST = await route();
  await withFetch(
    () => Response.json({ text: 'never' }),
    async (calls) => {
      const res = await POST(transcribeRequest(2048));
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { ok: false, error: 'voice_not_set_up' });
      assert.equal(calls.length, 0);
    },
  );
});

test('the secret is read from the OpenClaw secret store when process.env lacks it', async () => {
  delete process.env.RESCUE_RANGERS_WEBHOOK_SECRET;
  fs.mkdirSync(path.join(fakeHome, '.openclaw', 'secrets'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, '.openclaw', 'secrets', '.env'),
    `RESCUE_RANGERS_WEBHOOK_SECRET=${SECRET}\n`,
  );
  const POST = await route();
  try {
    await withFetch(
      () => Response.json({ text: 'From the store' }),
      async (calls) => {
        const res = await POST(transcribeRequest(2048));
        assert.equal(res.status, 200);
        assert.equal((calls[0].init.headers as Record<string, string>)['X-Rescue-Secret'], SECRET);
      },
    );
  } finally {
    fs.rmSync(path.join(fakeHome, '.openclaw'), { recursive: true, force: true });
    delete process.env.RESCUE_RANGERS_WEBHOOK_SECRET;
  }
});

test('an unregistered host is refused and n8n is never called', async () => {
  process.env.RESCUE_RANGERS_WEBHOOK_SECRET = SECRET;
  const prevEnv = process.env.NODE_ENV;
  (process.env as Record<string, string>).NODE_ENV = 'production';
  const POST = await route();
  try {
    await withFetch(
      () => Response.json({ text: 'never' }),
      async (calls) => {
        const res = await POST(transcribeRequest(2048, 'not-registered.example'));
        assert.equal(res.status, 403);
        assert.equal(calls.length, 0);
      },
    );
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv;
  }
});

test('no interview screen file uses the browser speech service or names the voice secret', () => {
  const root = path.join(__dirname, '../../src');
  const interviewDir = path.join(root, 'components/interview');
  for (const name of fs.readdirSync(interviewDir)) {
    const src = fs.readFileSync(path.join(interviewDir, name), 'utf8');
    assert.ok(!/SpeechRecognition/.test(src), `${name} must not use the browser speech service`);
  }
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );
  for (const file of walk(root).filter((f) => /\.(t|j)sx?$/.test(f))) {
    const src = fs.readFileSync(file, 'utf8');
    if (!/^\s*['"]use client['"]/.test(src)) continue;
    for (const banned of ['RESCUE_RANGERS_WEBHOOK_SECRET', 'INTERVIEW_STT_SECRET', 'blackceoautomations.com']) {
      assert.ok(!src.includes(banned), `${path.relative(root, file)} is browser code and must not name ${banned}`);
    }
  }
});
