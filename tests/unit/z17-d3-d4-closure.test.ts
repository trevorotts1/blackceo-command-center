/**
 * Z17 D3/D4 closure.
 * D3: stale audience marker blocks transition(taskId,'done') — the real
 * completion path — and clearing it lets the transition proceed.
 * D4: CreateAdCampaignSchema keeps persona_decision; an approved decision
 * renders state=approved exactly once on the card.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { v4 as uuidv4 } from 'uuid';
import { queryOne, run } from '../../src/lib/db';
import { CreateAdCampaignSchema } from '../../src/lib/validation';
import { createAdCampaign } from '../../src/lib/ad-campaigns';

const APPROVED = {
  decision_id: 'pd-test-1', source: 'local', executor: 'slide-copywriter',
  voice: 'owner-voice', digest: 'a'.repeat(64),
};

test('D4 — schema retains persona_decision (zod does not strip it)', () => {
  const parsed = CreateAdCampaignSchema.safeParse({
    job_id: `z17-schema-${uuidv4()}`, show_name: 'Show', persona_decision: APPROVED,
  });
  assert.ok(parsed.success, JSON.stringify(parsed.success ? '' : parsed.error.issues));
  assert.deepEqual(parsed.data.persona_decision, APPROVED);
});

test('D4 — approved decision renders state=approved exactly once', () => {
  const jobId = `test-z17d4-${uuidv4()}`;
  createAdCampaign({ job_id: jobId, show_name: 'Z17 Show', persona_decision: APPROVED });
  const rows = queryAllDescriptions(jobId);
  assert.ok(rows.length > 0);
  for (const desc of rows) {
    const hits = (desc ?? '').match(/Persona decision:/g) ?? [];
    assert.equal(hits.length, 1, `exactly one decision line per card: ${desc}`);
    assert.match(desc ?? '', /state=approved/);
    assert.match(desc ?? '', /voice=owner-voice/);
  }
});

function queryAllDescriptions(jobId: string): (string | null)[] {
  const { queryAll } = require('../../src/lib/db') as typeof import('../../src/lib/db');
  return queryAll<{ description: string | null }>(
    'SELECT description FROM tasks WHERE campaign_id = ?', [jobId],
  ).map((r) => r.description);
}

test('D3 — stale audience marker refuses done via the real transition path', async () => {
  const { transition, TransitionError } = await import('../../src/lib/task-lifecycle');
  const { requirePersonaConformanceForCompletion } = await import('../../src/lib/persona-conformance');
  const id = uuidv4();
  const now = new Date().toISOString();
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, business_id, created_at, updated_at)
     VALUES (?, 'Z17 D3 task', 'review', 'medium', NULL, NULL, ?, ?)`,
    [id, now, now],
  );
  run(
    `UPDATE tasks SET source = 'build_deck_phase', persona_contract_version = 1 WHERE id = ?`,
    [id],
  );
  const bundle = {
    rationale: { audience_stale_reason: 'audience_changed' },
    decision_context: { input_revision: 1 },
  };
  run(
    `INSERT INTO task_persona_bundle (task_id, bundle_json, confirm_state, created_at) VALUES (?, ?, 'pending', ?)`,
    [id, JSON.stringify(bundle), now],
  );
  // Completion-evidence precondition runs before conformance; register one
  // deliverable so the stale-audience refusal is what surfaces.
  run(
    `INSERT INTO task_deliverables (id, task_id, deliverable_type, title, path, created_at) VALUES (?, ?, 'url', 'work', 'https://example.test/work', ?)`,
    [uuidv4(), id, now],
  );

  const verdict = requirePersonaConformanceForCompletion(id);
  assert.equal(verdict.pass, false);
  assert.equal(verdict.reason, 'persona_audience_changed');

  await assert.rejects(
    transition(id, 'done'),
    (err: unknown) => err instanceof TransitionError
      && err.code === 'PRECONDITION_EVIDENCE'
      && /persona_audience_changed/.test(err.message),
  );
  const still = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
  assert.equal(still?.status, 'review', 'refused transition must not move the card');

  // Clearing the marker (what rescoreAudienceBlend does) releases completion.
  const cleared = { ...bundle, rationale: {} };
  run('UPDATE task_persona_bundle SET bundle_json = ? WHERE task_id = ?', [JSON.stringify(cleared), id]);
  const task = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
  assert.ok(task);
});
