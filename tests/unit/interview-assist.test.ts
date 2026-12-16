/**
 * BU-17 — the "I am not sure" helper.
 *
 * Three checks against a stub gateway client (no socket is opened):
 *   1. a history that grows a narration line first and the answer after it
 *      yields ONLY the answer — never the narration joined in;
 *   2. a gateway that throws still returns the registry's own suggestions with
 *      HTTP 200, so the owner always has something to tap;
 *   3. no response ever carries the word "gateway" (the raw error stays in the
 *      server log).
 *
 * The interval is 10 ms so the settle rule is exercised without slowing the
 * suite.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { getDb, run } from '../../src/lib/db';
import { ensureTenantInterview } from '../../src/lib/interview/remote-store';

process.env.MC_API_TOKEN = 'fixture-api-token';
process.env.MC_INTERVIEW_COOKIE_SECRET = 'fixture-cookie-key';
process.env.MC_INTERVIEW_SECRET = 'fixture-encryption-key';
process.env.OPENCLAW_WORKSPACE_ROOT = process.env.CC_TEST_FIXTURE_ROOT;
process.env.OPENCLAW_SKILL23_SCRIPTS = path.join(process.env.CC_TEST_FIXTURE_ROOT!, 'absent-scripts');
process.env.INTERVIEW_ASSIST_POLL_MS = '10';
process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  'self.example': {
    tenantId: 'operator',
    companyId: 'company-self',
    kind: 'self',
    installationId: 'install-self',
  },
});

getDb();
run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [
  'company-self',
  'company-self',
  'company-self',
]);

const SESSION_KEY = 'agent:main:interview-fixture';
const interview = ensureTenantInterview('operator');
run('UPDATE tenant_interviews SET gateway_session_id=? WHERE tenant_id=?', [
  SESSION_KEY,
  'operator',
]);
assert.equal(interview.tenant_id, 'operator');

const INDUSTRY_SUGGESTIONS = [
  'Coaching or consulting',
  'Real estate',
  'Home or local services',
  'Online store',
  'Software',
  'Marketing agency',
  'Content creator',
  'Health and wellness',
];

function assistRequest(): NextRequest {
  return new NextRequest('https://self.example/api/interview/assist', {
    method: 'POST',
    headers: {
      host: 'self.example',
      authorization: 'Bearer fixture-api-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ questionId: 'industry' }),
  });
}

test('only the settled final answer becomes the suggestions, never the narration', async () => {
  const { POST: assist } = await import('../../src/app/api/interview/assist/route');
  const { OpenClawClient } = await import('../../src/lib/openclaw/client');
  const proto = OpenClawClient.prototype;
  const originals = {
    isConnected: proto.isConnected,
    getSessionHistory: proto.getSessionHistory,
    sendMessage: proto.sendMessage,
  };
  const ownerTurn = { role: 'user', content: '[INTERVIEW-HELPER] fixture prompt' };
  const narration = { role: 'assistant', content: 'Here are three for you:' };
  const finalLine = {
    role: 'assistant',
    content: 'Coaching or consulting\nReal estate\nHome or local services',
  };
  let reads = 0;
  proto.isConnected = () => true;
  proto.sendMessage = async () => {};
  proto.getSessionHistory = async () => {
    reads++;
    if (reads === 1) return []; // baseline, before the helper message
    if (reads === 2) return [ownerTurn];
    if (reads === 3) return [ownerTurn, narration];
    if (reads === 4) return [ownerTurn, narration, finalLine];
    return [ownerTurn, narration, finalLine]; // two equal polls: settled
  };

  try {
    const response = await assist(assistRequest());
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes('gateway'), 'no raw gateway text in the response');
    assert.ok(!text.includes('Here are three for you:'), 'narration never becomes a suggestion');
    assert.deepEqual(JSON.parse(text), {
      ok: true,
      suggestions: ['Coaching or consulting', 'Real estate', 'Home or local services'],
      pending: false,
    });
  } finally {
    Object.assign(proto, originals);
  }
});

test('a throwing gateway still returns the registry suggestions with HTTP 200', async () => {
  const { POST: assist } = await import('../../src/app/api/interview/assist/route');
  const { OpenClawClient } = await import('../../src/lib/openclaw/client');
  const proto = OpenClawClient.prototype;
  const originals = {
    isConnected: proto.isConnected,
    getSessionHistory: proto.getSessionHistory,
    sendMessage: proto.sendMessage,
  };
  proto.isConnected = () => true;
  proto.getSessionHistory = async () => [];
  proto.sendMessage = async () => {
    throw new Error('gateway refused the message: ECONNREFUSED');
  };

  try {
    const response = await assist(assistRequest());
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes('gateway'), 'no raw gateway text in the response');
    assert.deepEqual(JSON.parse(text), {
      ok: true,
      suggestions: INDUSTRY_SUGGESTIONS,
      pending: false,
    });
  } finally {
    Object.assign(proto, originals);
  }
});

/* -------------------------------------------------------------------------- */
/* "Help me answer" (mode: 'coach')                                            */
/* -------------------------------------------------------------------------- */

function coachRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('https://self.example/api/interview/assist', {
    method: 'POST',
    headers: {
      host: 'self.example',
      authorization: 'Bearer fixture-api-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ questionId: 'what_you_sell', mode: 'coach', ...body }),
  });
}

/** Run one coach call against a stub gateway that replies `reply` (or throws). */
async function coachCall(
  body: Record<string, unknown>,
  reply: string | Error,
): Promise<{ status: number; text: string; sent: string[] }> {
  const { POST: assist } = await import('../../src/app/api/interview/assist/route');
  const { OpenClawClient } = await import('../../src/lib/openclaw/client');
  const proto = OpenClawClient.prototype;
  const originals = {
    isConnected: proto.isConnected,
    getSessionHistory: proto.getSessionHistory,
    sendMessage: proto.sendMessage,
  };
  const sent: string[] = [];
  let history: unknown[] = [];
  proto.isConnected = () => true;
  proto.getSessionHistory = async () => history;
  proto.sendMessage = async (_session: string, message: string) => {
    if (reply instanceof Error) throw reply;
    sent.push(message);
    history = [
      { role: 'user', content: message },
      { role: 'assistant', content: reply },
    ];
  };
  try {
    const response = await assist(coachRequest(body));
    return { status: response.status, text: await response.text(), sent };
  } finally {
    Object.assign(proto, originals);
  }
}

test('coach: an ASK: reply comes back as one follow-up question', async () => {
  const r = await coachCall({ draft: 'I help people' }, 'ASK: Who do you help most?');
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text), { ok: true, kind: 'ask', question: 'Who do you help most?' });
});

test('coach: an ANSWER: reply comes back as a suggested answer', async () => {
  const r = await coachCall(
    { draft: 'coaching', exchanges: [{ q: 'Who do you help?', a: 'new nurses' }] },
    'ANSWER: I coach new nurses through their first year.',
  );
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text), {
    ok: true,
    kind: 'answer',
    answer: 'I coach new nurses through their first year.',
  });
});

test('coach: a reply without ASK:/ANSWER: or a throwing gateway falls back with HTTP 200', async () => {
  const garbage = await coachCall({}, 'Sure! Here are some thoughts about your business.');
  assert.equal(garbage.status, 200);
  assert.equal(JSON.parse(garbage.text).kind, 'fallback');

  const thrown = await coachCall({}, new Error('gateway refused the message: ECONNREFUSED'));
  assert.equal(thrown.status, 200);
  assert.equal(JSON.parse(thrown.text).kind, 'fallback');
  assert.ok(!thrown.text.includes('gateway'), 'no raw gateway text in the response');
});

test('coach: after three follow-ups the helper is told to answer, and a question is refused', async () => {
  const exchanges = [
    { q: 'Q1?', a: 'a1' },
    { q: 'Q2?', a: 'a2' },
    { q: 'Q3?', a: 'a3' },
  ];
  const r = await coachCall({ draft: 'my draft words', exchanges }, 'ASK: One more?');
  assert.equal(JSON.parse(r.text).kind, 'fallback', 'a question after "answer now" is not passed on');
  const message = r.sent[0];
  assert.ok(message.startsWith('[INTERVIEW-HELPER]'));
  assert.ok(message.includes('Reply with "ANSWER: " now.'));
  assert.ok(message.includes('my draft words'), 'the draft is sent');
  for (const ex of exchanges) {
    assert.ok(message.includes(ex.q) && message.includes(ex.a), 'every exchange is sent');
  }
});

test('coach: "Tell me more" lets the helper ask once more; "Skip the questions" makes it answer', async () => {
  const exchanges = [
    { q: 'Q1?', a: 'a1' },
    { q: 'Q2?', a: 'a2' },
    { q: 'Q3?', a: 'a3' },
  ];
  const more = await coachCall({ exchanges, more: true }, 'ASK: What result do they get?');
  assert.equal(JSON.parse(more.text).kind, 'ask');
  assert.ok(!more.sent[0].includes('Reply with "ANSWER: " now.'));

  const skip = await coachCall({ answerNow: true }, 'ANSWER: We sell coaching.');
  assert.ok(skip.sent[0].includes('Reply with "ANSWER: " now.'));
  assert.equal(JSON.parse(skip.text).kind, 'answer');
});

test('coach: the default mode is unchanged (no kind field)', async () => {
  // what_you_sell has no registry suggestions; a throwing gateway shows the old shape.
  const { POST: assist } = await import('../../src/app/api/interview/assist/route');
  const { OpenClawClient } = await import('../../src/lib/openclaw/client');
  const proto = OpenClawClient.prototype;
  const originals = { isConnected: proto.isConnected, getSessionHistory: proto.getSessionHistory, sendMessage: proto.sendMessage };
  proto.isConnected = () => true;
  proto.getSessionHistory = async () => [];
  proto.sendMessage = async () => {
    throw new Error('down');
  };
  try {
    const res = await assist(assistRequest());
    const data = JSON.parse(await res.text());
    assert.equal(data.kind, undefined);
    assert.equal(data.pending, false);
    assert.ok(Array.isArray(data.suggestions));
  } finally {
    Object.assign(proto, originals);
  }
});

test('coach: more than eight calls for one question fall back without reaching the helper', async () => {
  // Earlier coach tests used what_you_sell; use a fresh question for a clean count.
  const { POST: assist } = await import('../../src/app/api/interview/assist/route');
  const { OpenClawClient } = await import('../../src/lib/openclaw/client');
  const proto = OpenClawClient.prototype;
  const originals = { isConnected: proto.isConnected, getSessionHistory: proto.getSessionHistory, sendMessage: proto.sendMessage };
  let sends = 0;
  let history: unknown[] = [];
  proto.isConnected = () => true;
  proto.getSessionHistory = async () => history;
  proto.sendMessage = async () => {
    sends++;
    history = [...history, { role: 'user', content: 'x' }, { role: 'assistant', content: 'ASK: More?' }];
  };
  const req = () =>
    new NextRequest('https://self.example/api/interview/assist', {
      method: 'POST',
      headers: { host: 'self.example', authorization: 'Bearer fixture-api-token', 'content-type': 'application/json' },
      body: JSON.stringify({ questionId: 'ideal_customer', mode: 'coach' }),
    });
  try {
    for (let i = 0; i < 9; i++) await assist(req());
    assert.equal(sends, 8);
  } finally {
    Object.assign(proto, originals);
  }
});
