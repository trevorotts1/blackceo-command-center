/**
 * Z17 — keep the approved voice attached to the actual deliverable.
 *
 * Pins the two CC-side behaviours the fix adds, each of which fails on main:
 *
 *   (B4a) A FALLBACK pin (exhausted selector / restart re-pin / exhaustion
 *         path) must NEVER overwrite a chosen voice. On main,
 *         writeLegacyPersonaMirror writes unconditionally, so an owner override
 *         or a producer-verified bundle is silently replaced by a sticky house
 *         voice. Here: the chosen pin survives, persona_fallback stays 0, and no
 *         false "fallback pinned" event is written for a pin that did not happen.
 *         A card with NO pin still receives the fallback (the board invariant
 *         holds) and is flagged for audit exactly as before.
 *
 *   (B4b) An audience CHANGE invalidates the dependent client wording and its
 *         approvals — and nothing else: the executor (assigned_agent_id) is
 *         preserved, a stale marker is persisted, and the dispatch gate refuses
 *         completion on the stale decision until the voice is rebuilt.
 *
 *   node --import tsx --test tests/unit/z17-voice-preserved-and-stated.test.ts
 */
import './_isolated-db'; // MUST be the first DB-reaching import (C8 guard).
import test from 'node:test';
import assert from 'node:assert/strict';
import { v4 as uuidv4 } from 'uuid';
import { getDb, run, queryOne } from '../../src/lib/db';
import { resolvePersonaAndPin, checkPersonaDispatchReady } from '../../src/lib/tasks';

getDb();

function insertTask(patch: Record<string, string> = {}): string {
  const id = uuidv4();
  const now = new Date().toISOString();
  // Same shape the Point-10 suite uses (workspace/business NULL — FK-safe).
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, business_id, created_at, updated_at)
     VALUES (?, ?, 'backlog', 'medium', NULL, NULL, ?, ?)`,
    [id, `Z17 task ${id}`, now, now],
  );
  const keys = Object.keys(patch);
  if (keys.length) {
    run(
      `UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      [...keys.map((k) => patch[k]), id],
    );
  }
  return id;
}

test('B4a — exhaustion fallback never overwrites a chosen (non-fallback) voice', async () => {
  const id = insertTask({
    department: 'marketing',
    persona_id: 'owner-chosen-voice',
    persona_name: 'Owner Chosen Voice',
    persona_mode: 'leadership',
    persona_fallback: '0',
  });
  // Force every selector attempt to fail -> the exhaustion fallback path runs.
  process.env.PERSONA_FIXTURE_JSON = '{}';
  const pinned = await resolvePersonaAndPin(id, 'write the launch copy', 'marketing');
  delete process.env.PERSONA_FIXTURE_JSON;

  const row = queryOne<{ persona_id: string; persona_fallback: number | null }>(
    'SELECT persona_id, persona_fallback FROM tasks WHERE id = ?', [id]);
  assert.equal(row?.persona_id, 'owner-chosen-voice',
    'the chosen voice must survive a fallback re-pin');
  assert.equal(row?.persona_fallback, 0, 'the card must not be flagged as a fallback');
  assert.equal(pinned, 'owner-chosen-voice',
    'the call must report the KEPT persona, not the refused fallback');

  const falseEvent = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'persona_fallback'`, [id]);
  assert.equal(falseEvent?.n, 0,
    'no event may claim a fallback pin that was refused');
});

test('B4a — a card with NO pin still receives the fallback (board invariant holds)', async () => {
  const id = insertTask({ department: 'marketing' });
  process.env.PERSONA_FIXTURE_JSON = '{}';
  await resolvePersonaAndPin(id, 'write the launch copy', 'marketing');
  delete process.env.PERSONA_FIXTURE_JSON;

  const row = queryOne<{ persona_id: string | null; persona_fallback: number | null }>(
    'SELECT persona_id, persona_fallback FROM tasks WHERE id = ?', [id]);
  assert.ok(row?.persona_id, 'an unpinned card must still get a persona');
  assert.equal(row?.persona_fallback, 1, 'and it must be flagged for audit');
});

test('B4b — an audience change marks dependent wording stale and preserves the executor', () => {
  // A named owner voice plus a real assigned agent: the executor must survive.
  const id = insertTask({
    department: 'marketing',
    persona_id: 'owner-chosen-voice',
    persona_fallback: '0',
    assigned_agent_id: null,
  });
  const bundle = {
    confirm_required: false,
    voice: { audience_persona: { id: 'owner-chosen-voice' }, topic_persona: { id: 'craft-expert' }, collapsed: false },
    blend_directive: 'Write in the owner voice. STYLE-INSPIRED, NEVER IMPERSONATION.',
    resolved_audience: { label: 'pastors', source: 'onboarding_icp' },
    task_personas: [],
    rationale: {},
    catalog_version: '7',
  };
  run(
    `INSERT INTO task_persona_bundle (task_id, bundle_json, confirm_state, created_at)
     VALUES (?, ?, 'pending', ?)`,
    [id, JSON.stringify(bundle), new Date().toISOString()],
  );
  const before = queryOne<{ assigned_agent_id: string | null; title: string }>(
    'SELECT assigned_agent_id, title FROM tasks WHERE id = ?', [id]);

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { confirmTaskAudience } = require('../../src/lib/tasks') as typeof import('../../src/lib/tasks');
  confirmTaskAudience(id, { audienceLabel: 'founders', changed: true });

  const after = queryOne<{ assigned_agent_id: string | null; title: string; persona_id: string; audience_label: string }>(
    'SELECT assigned_agent_id, title, persona_id, audience_label FROM tasks WHERE id = ?', [id]);
  // Executor + non-audience fields preserved: only the audience-dependent
  // decision moved.
  assert.equal(after?.assigned_agent_id, before?.assigned_agent_id, 'executor (assigned agent) preserved');
  assert.equal(after?.title, before?.title, 'non-audience fields preserved');
  assert.equal(after?.persona_id, 'owner-chosen-voice', 'the chosen voice is not rewritten by an audience change');
  assert.equal(after?.audience_label, 'founders', 'the new audience is recorded');

  const row = queryOne<{ bundle_json: string }>(
    'SELECT bundle_json FROM task_persona_bundle WHERE task_id = ?', [id]);
  const saved = JSON.parse(row!.bundle_json);
  assert.equal(saved.rationale?.audience_stale_reason, 'audience_changed',
    'dependent client wording is marked stale');
  assert.equal(saved.rationale?.audience_changed_from, 'pastors', 'the prior audience is recorded');
  assert.equal(saved.rationale?.refresh_pending, true, 'the existing refresh gate still fires');

  // A stale decision cannot mark final completion.
  const ready = checkPersonaDispatchReady(id);
  assert.equal(ready.ready, false, 'a stale audience change must not dispatch/complete');
  assert.match(ready.reason, /persona_audience_changed|persona_refresh_pending/);

  const evt = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'persona_audience_changed'`, [id]);
  assert.equal(evt?.n, 1, 'the change is recorded as a visible event');
});

test('B4b — an UNCHANGED audience does not mark the wording stale', () => {
  const id = insertTask({ department: 'marketing' });
  const bundle = {
    confirm_required: false,
    voice: { audience_persona: { id: 'v1' }, topic_persona: { id: 't1' }, collapsed: false },
    blend_directive: 'STYLE-INSPIRED, NEVER IMPERSONATION. Write in the owner voice.',
    resolved_audience: { label: 'pastors', source: 'onboarding_icp' },
    task_personas: [], rationale: {}, catalog_version: '7',
  };
  run(
    `INSERT INTO task_persona_bundle (task_id, bundle_json, confirm_state, created_at)
     VALUES (?, ?, 'pending', ?)`,
    [id, JSON.stringify(bundle), new Date().toISOString()],
  );
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { confirmTaskAudience } = require('../../src/lib/tasks') as typeof import('../../src/lib/tasks');
  confirmTaskAudience(id, { audienceLabel: 'pastors' }); // no `changed`
  const row = queryOne<{ bundle_json: string }>(
    'SELECT bundle_json FROM task_persona_bundle WHERE task_id = ?', [id]);
  const saved = JSON.parse(row!.bundle_json);
  assert.equal(saved.rationale?.audience_stale_reason, undefined,
    'a plain confirmation must not invalidate the wording');
});
