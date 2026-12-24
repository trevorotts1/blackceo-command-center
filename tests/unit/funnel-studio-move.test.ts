/**
 * MOVEIN — moving a client in: the box's engine hands its one move file to
 * Command Center and Command Center hands it to the app (Design 7, F116).
 *
 * node:test under tsx, the real routes, pairing and key on a throwaway
 * database; the app is a stand-in fetch.
 */
import './_isolated-db';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { getDb } from '../../src/lib/db';
import { canonicalJson, funnelStudioPrivateKeyPath, pairFunnelStudio } from '../../src/lib/funnel-studio-pair';
import * as move from '../../src/app/api/funnel-studio/move/route';

const APP = 'https://app.movein.test';
const TOKEN = 'movein-test-box-token';
const BOX_COMPANY = 'box-company';
const APP_COMPANY = '11111111-1111-4111-8111-111111111111';

Object.assign(process.env, {
  MC_API_TOKEN: TOKEN,
  MC_COMPANY_ID: BOX_COMPANY,
  CC_PUBLIC_URL: 'https://cc.movein.test',
  FUNNEL_STUDIO_APP_URL: APP,
});

type Json = Record<string, any>;
const realFetch = globalThis.fetch;
let sent: Array<{ url: string; headers: Headers; body: Json }> = [];
let publicKey = '';
let app: (body: Json) => Response;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const digest = ({ digest: _digest, ...file }: Json) => createHash('sha256').update(canonicalJson(file)).digest('hex');

function moveFile(over: Json = {}, campaigns: Json[] = [{ client_id: BOX_COMPANY, workspace_id: 'default', location_id: 'loc-1', run_id: 'run-a', revision: 3, goal: 'Fill the class.' }]): Json {
  const file = { version: 1, from: 'box', to: 'app', company_id: BOX_COMPANY, exported_at: '2026-12-23T12:00:00Z', campaigns, ...over };
  return { ...file, digest: over.digest ?? digest(file) };
}

async function ask(method: 'GET' | 'POST', init: { client?: string; body?: unknown; bearer?: string | null } = {}) {
  const url = `http://cc.movein.test/api/funnel-studio/move${method === 'GET' ? `?client=${init.client ?? BOX_COMPANY}` : ''}`;
  const headers: Record<string, string> = { host: 'cc.movein.test' };
  if (init.bearer !== null) headers.authorization = `Bearer ${init.bearer ?? TOKEN}`;
  const response = await move[method](
    new NextRequest(url, { method, headers, body: method === 'POST' ? JSON.stringify(init.body) : undefined }),
  );
  return { status: response.status, json: (await response.json()) as Json };
}

beforeEach(async () => {
  fs.rmSync(funnelStudioPrivateKeyPath(), { force: true });
  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Json;
    return json({ ok: true, box: { box_id: 'box_movein', company_id: APP_COMPANY, paired_at: '2026-12-23T12:00:00Z', ...body } }, 201);
  }) as typeof fetch;
  publicKey = (await pairFunnelStudio({ code: 'one-time-code-1234567890' })).public_key;
  sent = [];
  app = (body) => json({ ok: true, call: body.call, ...(body.move_file ? { campaign_count: body.move_file.campaigns.length } : {}) });
  globalThis.fetch = (async (url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Json;
    sent.push({ url: String(url), headers: new Headers(init.headers), body });
    return app(body);
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

test('MOVEIN: the file goes to the app under the paired company, signed, with every other field unchanged', async () => {
  const file = moveFile();
  const answer = await ask('POST', { body: { move_file: file } });
  assert.deepEqual([answer.status, answer.json], [200, { ok: true, digest: file.digest }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, `${APP}/api/v1/doors`);
  const { move_file: given, ...call } = sent[0].body;
  assert.deepEqual([call.call, call.direction, call.run_id], ['transfer_campaign', 'import', 'run-a']);
  assert.equal(given.company_id, APP_COMPANY);
  assert.deepEqual(given.campaigns, [{ ...file.campaigns[0], client_id: APP_COMPANY, workspace_id: APP_COMPANY }]);
  assert.equal(given.digest, digest(given));
  assert.ok(
    verify(
      null,
      Buffer.from(canonicalJson({ box_id: 'box_movein', timestamp: sent[0].headers.get('x-ufa-door-time'), call: sent[0].body })),
      createPublicKey(publicKey),
      Buffer.from(sent[0].headers.get('x-ufa-door-signature') ?? '', 'base64url'),
    ),
  );
});

test('MOVEIN: a box with no campaign sends an empty file, so the app can record the move', async () => {
  assert.equal((await ask('POST', { body: { move_file: moveFile({}, []) } })).status, 200);
  assert.deepEqual(sent[0].body.move_file.campaigns, []);
});

test('MOVEIN: the question before the move reaches the app and carries no campaign', async () => {
  assert.deepEqual(await ask('GET'), { status: 200, json: { ok: true } });
  assert.equal(sent[0].body.call, 'read_events');
  app = () => json({ ok: false, refusal: 'door_box_revoked', message: 'This box is no longer paired.' }, 403);
  assert.deepEqual([(await ask('GET')).status, (await ask('GET')).json.refusal], [403, 'door_box_revoked']);
  app = () => {
    throw new TypeError('fetch failed');
  };
  assert.equal((await ask('GET')).status, 503);
});

test('MOVEIN: another company and a changed file never leave the box', async () => {
  const other = { client_id: 'other-company', run_id: 'run-a' };
  const cases: Array<[unknown, number, string]> = [
    [{ move_file: moveFile({ company_id: 'other-company' }) }, 403, 'move_other_company'],
    [{ move_file: moveFile({}, [other]) }, 403, 'move_other_company'],
    [{ move_file: moveFile({ digest: '0'.repeat(64) }) }, 400, 'move_file_digest'],
    [{ move_file: moveFile({ from: 'app', to: 'app' }) }, 400, 'move_file_malformed'],
    [{ move_file: moveFile({ from: 'app', to: 'box' }) }, 403, 'move_other_company'],
    [{ move_file: moveFile({}, [null as unknown as Json]) }, 400, 'move_file_malformed'],
    [{}, 400, 'move_file_malformed'],
    [null, 400, 'move_file_malformed'],
  ];
  for (const [body, status, refusal] of cases) {
    const answer = await ask('POST', { body });
    assert.deepEqual([answer.status, answer.json.refusal], [status, refusal], JSON.stringify(body));
  }
  assert.deepEqual([(await ask('GET', { client: 'other-company' })).status, (await ask('GET', { client: '' })).status], [403, 403]);
  assert.equal(sent.length, 0);
});

test('MOVEBACK: the app is asked for its file, and that file goes back to it untouched', async () => {
  const own = { client_id: APP_COMPANY, workspace_id: APP_COMPANY, location_id: 'loc-1', run_id: 'run-b', revision: 4 };
  const file = moveFile({ from: 'app', to: 'box', company_id: APP_COMPANY }, [own]);
  const stays = { pages: 2, quizzes: 0 };
  app = () => json({ ok: true, move_file: file, stays });
  const back = async (client = BOX_COMPANY) => {
    const response = await move.GET(
      new NextRequest(`http://cc.movein.test/api/funnel-studio/move?client=${client}&back=1`, {
        headers: { host: 'cc.movein.test', authorization: `Bearer ${TOKEN}` },
      }),
    );
    return [response.status, (await response.json()) as Json] as const;
  };
  assert.deepEqual(await back(), [200, { ok: true, move_file: file, stays }]);
  const { request_key: _key, ...asked } = sent[0].body;
  assert.deepEqual(asked, { version: 1, call: 'transfer_campaign', door: 'chat', direction: 'export', run_id: 'none', move_file: null });
  assert.equal((await back('other-company'))[0], 403);
  assert.equal(sent.length, 1);

  app = () => json({ ok: true, campaign_count: 1 });
  assert.deepEqual(await ask('POST', { body: { move_file: file } }), { status: 200, json: { ok: true, digest: file.digest } });
  assert.deepEqual([sent[1].body.direction, sent[1].body.move_file], ['import', file]);
  app = () => json({ ok: false, refusal: 'door_move_back_refused', message: 'The campaigns changed.' }, 409);
  assert.equal((await ask('POST', { body: { move_file: file } })).json.refusal, 'door_move_back_refused');
  app = () => json({ ok: true });
  assert.equal((await back())[0], 502);
});

test('MOVEIN: only the box token, and only a paired box', async () => {
  for (const bearer of [null, 'not-the-token']) {
    assert.equal((await ask('GET', { bearer })).status, 401);
    assert.equal((await ask('POST', { bearer, body: { move_file: moveFile() } })).status, 401);
  }
  getDb().prepare('DELETE FROM funnel_studio_pairing').run();
  assert.equal((await ask('GET')).json.refusal, 'not_connected');
  assert.equal((await ask('POST', { body: { move_file: moveFile() } })).status, 409);
  assert.equal(sent.length, 0);
});

test('MOVEIN: a no from the app is passed on, and an answer that confirms nothing is never a yes', async () => {
  app = () => json({ ok: false, refusal: 'door_campaign_differs', message: 'The app already has that campaign.' }, 409);
  const no = await ask('POST', { body: { move_file: moveFile() } });
  assert.deepEqual([no.status, no.json.refusal], [409, 'door_campaign_differs']);
  for (const odd of [new Response('<html></html>'), json({ ok: true, campaign_count: 0 })]) {
    app = () => odd;
    assert.equal((await ask('POST', { body: { move_file: moveFile() } })).status, 502);
  }
});
