/**
 * E5 — "our side" stops become a notice with Try again and Tell support.
 *
 * Acceptance, from the unit card:
 *   • an A1 stop (report 2.1 row A1, `no_specialist_runtime`) sends ONE plain
 *     notice carrying no reason code and no file path;
 *   • SUPPORT produces exactly one Rescue Rangers post; a second SUPPORT inside
 *     15 minutes produces none;
 *   • RETRY (POST /api/tasks/{id}/resume) returns the card to the queue;
 *   • an A4 stop (a reason E2's table says fixes itself) sends nothing.
 *
 * Runs on the Node built-in runner:
 *   node --import tsx --test tests/unit/dec6-e5-stop-support.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const TMP_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-e5-stop-')), 'mission-control.test.db');
process.env.DATABASE_PATH = TMP_DB;
process.env.OPENCLAW_GATEWAY_URL = 'not-a-valid-url';
process.env.OPENCLAW_GATEWAY_TOKEN = '';
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
// The escalation rung is opt-in under a test runner; a fetch double below makes
// sure no packet can leave the process.
process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST = '1';
process.env.RESCUE_RANGERS_WEBHOOK_URL = 'https://rescue.example.invalid/hook';

type DbModule = typeof import('../../src/lib/db');
type StopCardModule = typeof import('../../src/lib/stop-card');

let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let closeDb: DbModule['closeDb'];
let stopCardPermanently: StopCardModule['stopCardPermanently'];
let escalateClientStopToSupport: StopCardModule['escalateClientStopToSupport'];

const posts: Array<Record<string, unknown>> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_u: string, init?: { body?: string }) => {
  posts.push(JSON.parse(String(init?.body ?? '{}')));
  return { ok: true } as Response;
}) as typeof globalThis.fetch;

let seq = 0;
function mkTask(): string {
  const id = `e5-stop-${++seq}`;
  run(
    `INSERT INTO tasks (id, title, description, status, department, workspace_id,
                        requester_chat_id, requester_channel, block_reason, block_audience)
     VALUES (?, ?, ?, 'blocked', 'general-task', NULL, ?, 'telegram', ?, 'OWNER')`,
    [id, `E5 card ${seq}`, 'A card used by the E5 stop tests.', '123456789',
      seq % 2 === 0 ? 'no_specialist_runtime' : 'gateway_down'],
  );
  return id;
}

test.before(async () => {
  const db: DbModule = await import('../../src/lib/db');
  ({ run, queryOne, closeDb } = db);
  db.getDb();
  ({ stopCardPermanently, escalateClientStopToSupport } = await import('../../src/lib/stop-card'));
  posts.length = 0;
});

test.after(() => {
  globalThis.fetch = realFetch;
  delete process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST;
  delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
  try { closeDb(); } catch { /* already closed */ }
  fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true });
});

test('an A1 stop sends ONE plain notice: no reason code, no file path', async () => {
  const id = mkTask();
  const r = await stopCardPermanently({
    taskId: id,
    source: 'client-request',
    reason: 'no_specialist_runtime',
    needs: 'No OpenClaw runtime for "Marketing". Wire ~/.openclaw/agents/<dept-slug>/ to release this department.',
    audience: 'OWNER',
    applyBlock: false,
  });
  assert.equal(r.blocked, true);
  assert.notEqual(r.delivery, 'no-action-needed', 'a support-owned stop is news to the client');

  const q = queryOne<{ question: string; recommendation: string }>(
    'SELECT question, recommendation FROM owner_questions WHERE task_id = ? AND kind = ?',
    [id, 'owner_block'],
  );
  assert.ok(q, 'the stop opened an owner question');
  assert.doesNotMatch(q!.question, /no_specialist_runtime|~\/|\.openclaw|dept-slug/);
  const { checkPlainMessage } = await import('../../src/lib/plain-message');
  assert.deepEqual(checkPlainMessage(q!.question).problems, []);
  assert.match(q!.question, /Best next step:/);
  assert.match(q!.question, /Tell support/);
  assert.match(q!.recommendation, /let support fix it/);
});

test('SUPPORT posts exactly one escalation; a second tap inside 15 minutes posts none', async () => {
  const id = mkTask();
  posts.length = 0;
  assert.equal(escalateClientStopToSupport(id), true);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(posts.length, 1, 'one client-request escalation reached Rescue Rangers');
  assert.match(String(posts[0].message), /\[client-request\]/);
  assert.equal(posts[0].agent, 'client-request', 'the housekeeping mute must not classify it as board noise');

  assert.equal(escalateClientStopToSupport(id), false, 'second tap is a no-op');
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(posts.length, 1, 'still exactly one post');
});

test('RETRY returns the card to the queue', async () => {
  const id = mkTask();
  const { POST } = await import('../../src/app/api/tasks/[id]/resume/route');
  const res = await POST(
    new NextRequest(`http://localhost/api/tasks/${id}/resume`, { method: 'POST' }),
    { params: Promise.resolve({ id }) },
  );
  assert.equal(res.status, 200);
  const row = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
  assert.equal(row?.status, 'backlog');
});

test('an A4 stop (fixes itself) sends nothing at all', async () => {
  const id = mkTask();
  run('UPDATE tasks SET block_reason = ? WHERE id = ?', ['gateway_down', id]);
  posts.length = 0;
  const r = await stopCardPermanently({
    taskId: id,
    source: 'client-request',
    reason: 'gateway_down',
    needs: 'Nothing for you to do.',
    audience: 'OWNER',
    applyBlock: false,
  });
  assert.equal(r.delivery, 'no-action-needed');
  assert.equal(r.notified, false);
  const q = queryOne('SELECT id FROM owner_questions WHERE task_id = ?', [id]);
  assert.equal(q, undefined, 'no question is opened for a stop that fixes itself');
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(posts.length, 0);
});
