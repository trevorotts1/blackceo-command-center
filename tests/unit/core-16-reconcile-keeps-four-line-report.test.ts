/**
 * core-16-reconcile-keeps-four-line-report.test.ts — CORE-16 on the RECONCILE
 * paths (order M6).
 *
 * The audit's evidence for M6 was: "Code live; 0 of 4 completions since carry
 * it (all four were automatic closures)". The webhook already stored the whole
 * four-line report; the automatic paths did not:
 *
 *   • stall reconcile (sessions.list says `done`) closed the card with the
 *     canned line "gateway session reported done (stall reconcile)" and never
 *     read the report the agent had already written;
 *   • marker reconcile kept only the first line of a real four-line reply.
 *
 * RED on main: the card and its task_completed event carry the canned/first
 * line, and a real NEEDS OWNER opens no question. GREEN here: the whole report
 * is stored and exactly one owner question opens.
 *
 * Hermetic: isolated temp DB (import _isolated-db FIRST), auto-QC off, and the
 * stall path's history/session probes are the module's own injectable options —
 * no network, no mocks.
 *
 *   node --import tsx --test tests/unit/core-16-reconcile-keeps-four-line-report.test.ts
 */
import './_isolated-db'; // MUST be first DB-reaching import.
process.env.DISABLE_QC_AUTO_SCORER = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import { v4 as uuidv4 } from 'uuid';
import { getDb, run, queryOne } from '../../src/lib/db';
import { executionSessionId } from '../../src/lib/execution-attempts';

getDb();

const REPORT = [
  'TASK_COMPLETE: Wrote the launch brief.',
  'WHERE: /deliverables/launch-brief.md',
  'NEEDS OWNER: Which of the two partners gets it first, A or B? I recommend A.',
  'NEXT: Book the kickoff for Monday.',
].join('\n');

const AGENT_ID = `agent-${uuidv4()}`;
run(`INSERT INTO agents (id, name, role, workspace_id, status) VALUES (?, 'M6 Worker', 'Department Head', NULL, 'working')`, [AGENT_ID]);
const WORKER_CONTEXT = JSON.stringify([null, null, null, null]);

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function seedExecution(): { taskId: string; executionId: string; sessionKey: string } {
  const taskId = uuidv4();
  const executionId = uuidv4();
  const sessionId = executionSessionId(AGENT_ID, executionId);
  const sessionKey = `agent:dept-marketing:${sessionId}`;
  const stamp = minutesAgo(30);
  // Task + a reachable deliverable: the review-evidence gate is exercised, not bypassed.
  run(
    `INSERT INTO tasks (id, title, status, assigned_agent_id, assignment_version, workspace_id, created_at, updated_at)
     VALUES (?, 'Write the launch brief', 'in_progress', ?, 0, NULL, ?, ?)`,
    [taskId, AGENT_ID, stamp, stamp],
  );
  run(
    `INSERT INTO task_deliverables (id, task_id, deliverable_type, title, path) VALUES (?, ?, 'url', 'Brief', ?)`,
    [uuidv4(), taskId, 'https://example.com/launch-brief'],
  );
  run(
    `INSERT INTO task_executions
      (id, task_id, assignment_version, agent_id, generation, worker_context, session_key, session_id,
       state, lease_owner, lease_expires_at, idempotency_key, provider, created_at, updated_at)
     VALUES (?, ?, 0, ?, 1, ?, ?, ?, 'running', ?, ?, ?, 'ollama', ?, ?)`,
    [executionId, taskId, AGENT_ID, WORKER_CONTEXT, sessionKey, sessionId, uuidv4(), stamp,
      `execution-${executionId}`, stamp, stamp],
  );
  // Leave exactly this row active so the reconcile judges one execution.
  run(`UPDATE task_executions SET state = 'succeeded' WHERE state IN ('accepted','running') AND id <> ?`, [executionId]);
  return { taskId, executionId, sessionKey };
}

const completionMessage = (taskId: string) =>
  queryOne<{ message: string }>(
    `SELECT message FROM events WHERE task_id = ? AND type = 'task_completed' ORDER BY created_at DESC LIMIT 1`,
    [taskId],
  )?.message ?? '';
const questionsFor = (taskId: string) =>
  queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM owner_questions WHERE task_id = ?', [taskId])?.n ?? 0;
const statusOf = (taskId: string) =>
  queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [taskId])?.status;

test('CORE-16: the report the agent already wrote survives a stall reconcile whole', async () => {
  const { taskId, sessionKey } = seedExecution();
  const { reconcileStalledExecutions } = await import('../../src/lib/jobs/execution-watcher');

  const result = await reconcileStalledExecutions({
    // The agent's last message is its report, stamped BEFORE the stall cutoff —
    // activity that is real but old, so the row is judged finished, not alive.
    reader: async () => [{ role: 'assistant', content: REPORT, ts: Date.now() - 2 * 60 * 60_000 }],
    sessions: async () => [{ key: sessionKey, status: 'done' }],
    gatewayConnected: true,
  });
  assert.equal(result.completed, 1);
  assert.notEqual(statusOf(taskId), 'in_progress', 'the card left in_progress on the completion path');

  const message = completionMessage(taskId);
  assert.match(message, /Wrote the launch brief\./);
  assert.match(message, /WHERE: \/deliverables\/launch-brief\.md/);
  assert.match(message, /NEXT: Book the kickoff for Monday\./);
  assert.doesNotMatch(message, /gateway session reported done \(stall reconcile\)/);
  assert.equal(questionsFor(taskId), 1, 'a real NEEDS OWNER opens exactly one owner question');
});

test('CORE-16: a session with nothing to show still closes on the canned line (no false report)', async () => {
  const { taskId, sessionKey } = seedExecution();
  const { reconcileStalledExecutions } = await import('../../src/lib/jobs/execution-watcher');
  const result = await reconcileStalledExecutions({
    reader: async () => [],
    sessions: async () => [{ key: sessionKey, status: 'done' }],
    gatewayConnected: true,
  });
  assert.equal(result.completed, 1);
  assert.match(completionMessage(taskId), /gateway session reported done \(stall reconcile\)/);
  assert.equal(questionsFor(taskId), 0, 'no report, no invented question');
});

test('CORE-16: the marker path keeps all four lines, not just the first', async () => {
  const { completionReportIn } = await import('../../src/lib/jobs/execution-watcher');
  const found = completionReportIn([{ role: 'assistant', content: `Done.\n${REPORT}` }]);
  assert.ok(found, 'a four-line reply is recognised');
  assert.match(found!.text, /WHERE: \/deliverables\/launch-brief\.md/);
  assert.match(found!.text, /NEXT: Book the kickoff for Monday\./);
  assert.match(found!.needsOwner ?? '', /Which of the two partners/);
  assert.equal(
    completionReportIn([{ role: 'assistant', content: 'Just chatting, no marker here.' }]),
    null,
    'chatter is not a completion',
  );
});
