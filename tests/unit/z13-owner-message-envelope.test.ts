/**
 * Z13 — the single-message owner-approval envelope.
 *
 * GET /api/tasks/[id]/messages/owner-ids?message_id=<id> returns ONE owner
 * message's authoritative record: its real text, company, original thread,
 * phase/revision when the writer recorded them, and its time.
 *
 * The gate this pins:
 *   - the default (no query parameter) response stays the bare sorted id array
 *     every existing client reads — byte-identical;
 *   - the envelope answers only for an id that IS an owner message on THIS
 *     task; a fabricated id, a non-owner activity and another task's message
 *     are all the same 404 (never an enumeration oracle);
 *   - a foreign-company task is 404 for the envelope exactly like an unknown one;
 *   - phase/revision are null unless the message's own metadata carries them.
 *
 * Real route handler, real NextRequest, throwaway DB (_isolated-db.ts).
 */

import './_isolated-db'; // MUST be first: points DATABASE_PATH at a throwaway DB.

// Pin the active company BEFORE any handler call (exact slug match wins).
process.env.COMPANY_SLUG = 'z13-company';

import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

import { getDb } from '../../src/lib/db';
import { GET as ownerIdsGET } from '../../src/app/api/tasks/[id]/messages/owner-ids/route';
import { getOwnerMessageEnvelope } from '../../src/lib/owner-message-ids';

const COMPANY_ID = 'z13-company-id';
const OWN_WORKSPACE = 'z13-own-workspace';
const FOREIGN_COMPANY_ID = 'z13-foreign-company-id';
const FOREIGN_WORKSPACE = 'z13-foreign-workspace';

function now(): string {
  return new Date().toISOString();
}

function seedCompanies(): void {
  const db = getDb();
  const t = now();
  db.prepare(
    `INSERT OR REPLACE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES (?, 'Z13 Company', 'z13-company', '{}', ?, ?)`,
  ).run(COMPANY_ID, t, t);
  db.prepare(
    `INSERT OR REPLACE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES (?, 'Z13 Foreign', 'z13-foreign', '{}', ?, ?)`,
  ).run(FOREIGN_COMPANY_ID, t, t);
}

function seedWorkspace(id: string, companyId: string): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO workspaces (id, name, slug, description, icon, company_id, sort_order)
       VALUES (?, 'Z13 Workspace', ?, 'fixture', '📁', ?, 100)`,
    )
    .run(id, id, companyId);
}

function seedTask(id: string, workspaceId: string, thread: { channel?: string; chat?: string } = {}): void {
  const t = now();
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO tasks
         (id, title, status, priority, workspace_id, business_id, requester_channel, requester_chat_id, created_at, updated_at)
       VALUES (?, ?, 'in_progress', 'medium', ?, 'default', ?, ?, ?, ?)`,
    )
    .run(id, `task ${id}`, workspaceId, thread.channel ?? 'telegram', thread.chat ?? '555', t, t);
}

function seedActivity(
  taskId: string,
  id: string,
  activityType: string,
  message: string,
  createdAt: string,
  agentId: string | null = null,
  metadata: string | null = null,
): void {
  getDb()
    .prepare(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, taskId, agentId, activityType, message, metadata, createdAt);
}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

async function call(taskId: string, messageId?: string) {
  const url = `http://localhost/api/tasks/${taskId}/messages/owner-ids${messageId ? `?message_id=${encodeURIComponent(messageId)}` : ''}`;
  const res = await ownerIdsGET(new NextRequest(url), ctx(taskId));
  return { res, body: (await res.json()) as unknown };
}

test.before(() => {
  seedCompanies();
  seedWorkspace(OWN_WORKSPACE, COMPANY_ID);
  seedWorkspace(FOREIGN_WORKSPACE, FOREIGN_COMPANY_ID);
});

/* ═══════════════════════ Z13 envelope ═══════════════════════ */

test('Z13: the default response is STILL the bare sorted id array (old clients unchanged)', async () => {
  const TASK = 'z13-task-legacy';
  seedTask(TASK, OWN_WORKSPACE);
  seedActivity(TASK, 'z13-b', 'owner_message', 'second', '2026-12-13T11:00:00.000Z');
  seedActivity(TASK, 'z13-a', 'owner_message', 'first', '2026-12-13T10:00:00.000Z');

  const { res, body } = await call(TASK);

  assert.equal(res.status, 200);
  assert.deepEqual(body, ['z13-a', 'z13-b']);
});

test('Z13: ?message_id returns the authoritative envelope for that one message', async () => {
  const TASK = 'z13-task-envelope';
  seedTask(TASK, OWN_WORKSPACE, { channel: 'telegram', chat: '777' });
  seedActivity(
    TASK, 'z13-env-1', 'owner_message', 'yes, skip P-CONVERTER for this deck',
    '2026-12-13T10:15:00.000Z', null,
    JSON.stringify({ phase_id: 'P-CONVERTER', revision: 'r3' }),
  );

  const { res, body } = await call(TASK, 'z13-env-1');

  assert.equal(res.status, 200);
  assert.deepEqual(body, {
    id: 'z13-env-1',
    task_id: TASK,
    company_id: COMPANY_ID,
    thread: { channel: 'telegram', chat_id: '777' },
    phase: 'P-CONVERTER',
    revision: 'r3',
    created_at: '2026-12-13T10:15:00.000Z',
    text: 'yes, skip P-CONVERTER for this deck',
  });
});

test('Z13: phase and revision are null when the message carries none — never invented', async () => {
  const TASK = 'z13-task-nullrev';
  seedTask(TASK, OWN_WORKSPACE);
  seedActivity(TASK, 'z13-plain-1', 'owner_message', 'go ahead', '2026-12-13T10:00:00.000Z');

  const { body } = await call(TASK, 'z13-plain-1');
  const env = body as { phase: string | null; revision: string | null };

  assert.equal(env.phase, null);
  assert.equal(env.revision, null);
});

test('Z13: a fabricated id, a non-owner activity and another task\'s message are the SAME 404', async () => {
  const TASK = 'z13-task-scope';
  const OTHER = 'z13-task-other';
  seedTask(TASK, OWN_WORKSPACE);
  seedTask(OTHER, OWN_WORKSPACE);
  seedActivity(TASK, 'z13-real', 'owner_message', 'yes', '2026-12-13T10:00:00.000Z');
  seedActivity(TASK, 'z13-status', 'status_changed', 'status words', '2026-12-13T10:01:00.000Z');
  seedActivity(OTHER, 'z13-other-msg', 'owner_message', 'not yours', '2026-12-13T10:02:00.000Z');

  for (const mid of ['z13-fabricated', 'z13-status', 'z13-other-msg']) {
    const { res, body } = await call(TASK, mid);
    assert.equal(res.status, 404, `${mid} must be 404`);
    assert.deepEqual(body, { error: 'Message not found' }, `${mid} must not disclose WHY`);
  }
});

test('Z13: a foreign-company task answers the envelope as 404, like an unknown one', async () => {
  const FOREIGN_TASK = 'z13-task-foreign';
  seedTask(FOREIGN_TASK, FOREIGN_WORKSPACE);
  seedActivity(FOREIGN_TASK, 'z13-foreign-msg', 'owner_message', 'not this box', '2026-12-13T10:00:00.000Z');

  const { res, body } = await call(FOREIGN_TASK, 'z13-foreign-msg');

  assert.equal(res.status, 404);
  assert.deepEqual(body, { error: 'Message not found' });
});

test('Z13: the envelope never enumerates — one message_id answers one record', async () => {
  const TASK = 'z13-task-enum';
  seedTask(TASK, OWN_WORKSPACE);
  seedActivity(TASK, 'z13-e1', 'owner_message', 'one', '2026-12-13T10:00:00.000Z');
  seedActivity(TASK, 'z13-e2', 'owner_message', 'two', '2026-12-13T10:01:00.000Z');

  const { body } = await call(TASK, 'z13-e1');

  assert.equal(Array.isArray(body), false, 'an opted-in answer is one record, never a list');
  assert.equal((body as { id: string }).id, 'z13-e1');
});

test('Z13: getOwnerMessageEnvelope refuses a task/message pair that do not belong together', () => {
  const A = 'z13-task-pair-a';
  const B = 'z13-task-pair-b';
  seedTask(A, OWN_WORKSPACE);
  seedTask(B, OWN_WORKSPACE);
  seedActivity(A, 'z13-pair-msg', 'owner_message', 'belongs to A', '2026-12-13T10:00:00.000Z');

  assert.notEqual(getOwnerMessageEnvelope(A, 'z13-pair-msg'), null);
  assert.equal(getOwnerMessageEnvelope(B, 'z13-pair-msg'), null);
  assert.equal(getOwnerMessageEnvelope(A, ''), null);
  assert.equal(getOwnerMessageEnvelope('', 'z13-pair-msg'), null);
});
