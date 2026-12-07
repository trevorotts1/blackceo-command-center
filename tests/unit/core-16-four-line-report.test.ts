/**
 * core-16-four-line-report.test.ts — CORE-16: the four-line report.
 *
 * Proof required by the unit:
 *   • a four-line reply stores all four lines with the completion summary;
 *   • a one-line reply still completes the task (older agent, older box);
 *   • `NEEDS OWNER: <question>` opens exactly one question in the existing
 *     owner-question store, and a repeat opens none.
 *
 * RED before the fix: the completion reader kept only the first line (the
 * WHERE/NEEDS OWNER/NEXT lines were dropped) and opened no question at all.
 *
 * Hermetic: DATABASE_PATH is a throwaway temp file (import _isolated-db FIRST),
 * auto-QC is disabled, no sender is wired, and the webhook signature gate is
 * off (no WEBHOOK_SECRET). Every task carries a real file deliverable so the
 * FIX 25 evidence gate is exercised, not bypassed.
 */
import './_isolated-db'; // MUST be first.
import './_disable-qc';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

delete process.env.WEBHOOK_SECRET;
process.env.MC_API_TOKEN = 'core16-fixture-token';
process.env.MC_INSTALLATION_ID = 'core16-fixture-install';
process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  localhost: { kind: 'self', tenantId: 'core16-fixture', companyId: 'default', installationId: 'core16-fixture-install' },
});

type DbModule = typeof import('../../src/lib/db');
let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let queryAll: DbModule['queryAll'];
let closeDb: DbModule['closeDb'];

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core16-'));
const AGENT_ID = '00000000-0000-4000-8000-00000000c016';
let counter = 0;

const nextTask = (): string => `core16-task-${++counter}-${Date.now()}`;

function seedTask(id: string, title: string): void {
  run('INSERT INTO tasks (id, title, status, priority, assigned_agent_id, workspace_id) VALUES (?, ?, ?, ?, ?, ?)', [
    id, title, 'in_progress', 'high', AGENT_ID, 'default',
  ]);
  const file = path.join(ROOT, `${id}.txt`);
  fs.writeFileSync(file, 'delivered content, non-empty\n');
  run(
    `INSERT INTO task_deliverables (id, task_id, deliverable_type, title, path)
     VALUES (?, ?, 'file', ?, ?)`,
    [`${id}-deliv`, id, `deliverable for ${id}`, file],
  );
}

const statusOf = (id: string): string | undefined =>
  queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id])?.status;

const completionMessage = (id: string): string | undefined =>
  queryOne<{ message: string }>(
    `SELECT message FROM events WHERE task_id = ? AND type = 'task_completed' ORDER BY created_at DESC LIMIT 1`,
    [id],
  )?.message;

const questionRows = (id: string): Array<{ question: string; recommendation: string }> =>
  queryAll<{ question: string; recommendation: string }>(
    'SELECT question, recommendation FROM owner_questions WHERE task_id = ?',
    [id],
  );

async function postCompletion(body: Record<string, unknown>): Promise<Response> {
  const { NextRequest } = await import('next/server');
  const { POST } = await import('../../src/app/api/webhooks/agent-completion/route');
  const req = new NextRequest('http://localhost/api/webhooks/agent-completion', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return POST(req);
}

test.before(async () => {
  ({ run, queryOne, queryAll, closeDb } = await import('../../src/lib/db'));
  run("INSERT OR IGNORE INTO companies (id, name, slug) VALUES ('default', 'Default Company', 'default')");
  run("INSERT OR IGNORE INTO workspaces (id, name, slug, sort_order) VALUES ('default', 'Default', 'default', 0)");
  run(
    `INSERT INTO agents (id, name, role, status, workspace_id) VALUES (?, ?, ?, ?, ?)`,
    [AGENT_ID, 'CORE16 Builder', 'builder', 'working', 'default'],
  );
});

test.after(() => {
  try { closeDb(); } catch { /* best-effort */ }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('CORE-16: a four-line reply stores all four lines with the completion summary', async () => {
  const id = nextTask();
  seedTask(id, 'Write the launch brief');
  const res = await postCompletion({
    task_id: id,
    message: [
      'TASK_COMPLETE: Wrote the launch brief.',
      'WHERE: /deliverables/launch-brief.md',
      'NEEDS OWNER: none',
      'NEXT: Send it to the two named partners.',
    ].join('\n'),
  });
  assert.equal(res.status, 200);
  assert.equal(statusOf(id), 'review', 'the completion still moves the card to review');

  const message = completionMessage(id) ?? '';
  assert.match(message, /Wrote the launch brief\./);
  assert.match(message, /WHERE: \/deliverables\/launch-brief\.md/);
  assert.match(message, /NEXT: Send it to the two named partners\./);
  assert.equal(questionRows(id).length, 0, 'NEEDS OWNER: none opens no question');
});

test('CORE-16: a one-line reply still completes the task', async () => {
  const id = nextTask();
  seedTask(id, 'Reconcile the vendor invoices');
  const res = await postCompletion({ task_id: id, message: 'TASK_COMPLETE: Reconciled the vendor invoices.' });
  assert.equal(res.status, 200);
  assert.equal(statusOf(id), 'review');
  assert.match(completionMessage(id) ?? '', /Reconciled the vendor invoices\./);
});

test('CORE-16: NEEDS OWNER opens exactly one question, and a repeat opens none', async () => {
  const id = nextTask();
  seedTask(id, 'Pick the podcast cover art');
  const res = await postCompletion({
    task_id: id,
    message: [
      'TASK_COMPLETE: Drafted three cover art options.',
      'WHERE: /deliverables/cover-options/',
      'NEEDS OWNER: Which cover do you want, A or B? I recommend A.',
      'NEXT: none',
    ].join('\n'),
  });
  assert.equal(res.status, 200);

  const rows = questionRows(id);
  assert.equal(rows.length, 1, 'exactly one question opened');
  assert.match(rows[0].question, /Which cover do you want, A or B\?/);
  assert.ok(rows[0].recommendation.trim().length > 0, 'the store always records a recommendation');

  // A repeat completion for the same card finds the open question: no second row.
  const { openNeedsOwnerQuestion } = await import('../../src/lib/completion-report');
  openNeedsOwnerQuestion(id, 'Pick the podcast cover art', 'Which cover do you want, A or B?');
  assert.equal(questionRows(id).length, 1, 'the partial unique index keeps it to one open question');
});
