/**
 * F9 — a Skill 75 ad-campaign card is engine-owned; no board sweep touches it.
 *
 * THE DEFECT (Fable report 2.4 G): createAdCampaign() inserts one Backlog card
 * per stage with assigned_agent_id NULL and NO `source`, so the intake-advance
 * sweep selected every stage card like ordinary queued work, routed it, and
 * dispatched it — a SECOND executor beside the Skill 75 run, complete with the
 * audience-confirm hold, the review-evidence gate and owner-question reminders
 * every 24 hours. The Command Center already refuses this for presentation
 * decks (build_deck / build_deck_phase) and the podcast engine; ad campaigns
 * were never added to that vocabulary.
 *
 * WHAT THIS SUITE PINS
 *   1. every card of a Skill 75 campaign carries source='ad-campaign',
 *   2. the intake-advance sweep routes 0 and dispatches 0 of them,
 *   3. the dispatcher's engine-owned guard refuses one handed to it directly,
 *   4. the backfill migration stamps a legacy ad card and leaves other cards alone.
 */
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.INTAKE_ADVANCE_GRACE_SECONDS = '0';
process.env.INTAKE_ADVANCE_BATCH = '100';
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
delete process.env.CC_OPERATOR_CHAT_ID;

import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getDb, run, queryOne } from '../../src/lib/db';
import { createAdCampaign } from '../../src/lib/ad-campaigns';
import { SKILL75_STAGE_SLUGS } from '../../src/lib/validation';
import { runIntakeAdvanceSweep } from '../../src/lib/jobs/intake-advance-sweep';
import { autoDispatchTask } from '../../src/lib/task-dispatcher';
import { migrations } from '../../src/lib/db/migrations';
import type { RoutingDecision } from '../../src/lib/routing/department-router';

getDb();

interface Fixture { company: string; workspace: string; worker: string }

function fixture(): Fixture {
  const company = randomUUID();
  const workspace = randomUUID();
  const worker = randomUUID();
  const now = new Date().toISOString();
  run('INSERT INTO companies(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)',
    [company, 'Fixture Co', company, now, now]);
  run('INSERT INTO workspaces(id,slug,name,company_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    [workspace, workspace, 'General Task', company, now, now]);
  run('INSERT INTO agents(id,name,role,workspace_id,is_master,status,created_at,updated_at) VALUES(?,?,?,?,0,?,?,?)',
    [worker, 'Fixture Worker', 'specialist', workspace, 'standby', now, now]);
  return { company, workspace, worker };
}

function assignedDecision(f: Fixture): Extract<RoutingDecision, { status: 'assigned' }> {
  return {
    status: 'assigned',
    routing: {
      agentId: f.worker,
      agentName: 'Fixture Worker',
      department: 'General Task',
      workspaceId: f.workspace,
      companyId: f.company,
      score: 1,
      reason: 'fixture route',
      method: 'general',
    },
  };
}

function skill75Campaign(f: Fixture): string {
  const jobId = `f9-s75-${randomUUID()}`;
  createAdCampaign({
    job_id: jobId,
    show_name: 'Fixture Show',
    workspace: f.workspace,
    stages: SKILL75_STAGE_SLUGS.map((slug) => ({ slug })),
  });
  return jobId;
}

test('[F9] every Skill 75 campaign card is stamped source=ad-campaign', () => {
  const f = fixture();
  const jobId = skill75Campaign(f);
  const rows = queryOne<{ total: number; stamped: number }>(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN source = 'ad-campaign' THEN 1 ELSE 0 END) AS stamped
       FROM tasks WHERE campaign_id = ?`,
    [jobId],
  )!;
  assert.equal(rows.total, 13, 'epic + twelve stage cards');
  assert.equal(rows.stamped, 13, 'every card carries its producer source');
});

test('[F9] the intake-advance sweep routes 0 and dispatches 0 ad-campaign cards', async () => {
  const f = fixture();
  const jobId = skill75Campaign(f);

  const routed: string[] = [];
  const dispatched: string[] = [];
  const result = await runIntakeAdvanceSweep({
    route: async () => {
      routed.push('called');
      return assignedDecision(f);
    },
    dispatch: async (id: string) => {
      dispatched.push(id);
      return { status: 'held' as const, reason: 'fixture dispatch recorder' };
    },
  });
  void result;

  const cards = queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tasks WHERE campaign_id = ?', [jobId])!.n;
  assert.equal(cards, 13);

  assert.deepEqual(routed, [], 'the sweep must not route an ad-campaign card');
  assert.deepEqual(dispatched, [], 'the sweep must not dispatch an ad-campaign card');

  const stillQueued = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks WHERE campaign_id = ? AND status = 'backlog' AND assigned_agent_id IS NULL`,
    [jobId],
  )!;
  assert.equal(stillQueued.n, 13, 'every card is untouched, still unassigned backlog');
});

test('[F9] the dispatcher guard refuses an ad-campaign card handed to it directly', async () => {
  const f = fixture();
  const jobId = skill75Campaign(f);
  const card = queryOne<{ id: string }>('SELECT id FROM tasks WHERE campaign_id = ? AND stage_slug != ?', [jobId, 'epic'])!;
  run('UPDATE tasks SET assigned_agent_id = ? WHERE id = ?', [f.worker, card.id]);

  const outcome = await autoDispatchTask(card.id, 'f9-test');
  assert.equal(outcome.status, 'held');

  const hold = queryOne<{ message: string }>(
    `SELECT message FROM task_activities
      WHERE task_id = ? AND message LIKE '%the board does not dispatch this card%'`,
    [card.id],
  );
  assert.ok(hold, 'the refusal is visible on the card');
});

test('[F9] the backfill stamps a legacy ad card and leaves other tasks alone', () => {
  const f = fixture();
  const now = new Date().toISOString();
  const legacyAd = `f9-legacy-${randomUUID()}`;
  const boardCard = `f9-board-${randomUUID()}`;
  run(
    `INSERT INTO tasks (id,title,description,status,priority,workspace_id,created_at,updated_at)
     VALUES (?,?,?,'backlog','medium',?,?,?)`,
    [legacyAd, 'Legacy ad stage', '[fb-ad-run] stage=research\njob_id=legacy', f.workspace, now, now],
  );
  run(
    `INSERT INTO tasks (id,title,description,status,priority,workspace_id,created_at,updated_at)
     VALUES (?,?,?,'backlog','medium',?,?,?)`,
    [boardCard, 'Ordinary board card', 'plain description', f.workspace, now, now],
  );

  const migration = migrations.find((m) => m.id === '185');
  assert.ok(migration, 'migration 185 exists');
  const db = getDb();
  migration!.up(db);

  assert.equal(queryOne<{ source: string | null }>('SELECT source FROM tasks WHERE id = ?', [legacyAd])!.source, 'ad-campaign');
  assert.equal(queryOne<{ source: string | null }>('SELECT source FROM tasks WHERE id = ?', [boardCard])!.source, null,
    'a non-ad card keeps source NULL');

  // Idempotent: a second run changes nothing and throws nothing.
  migration!.up(db);
  assert.equal(queryOne<{ source: string | null }>('SELECT source FROM tasks WHERE id = ?', [legacyAd])!.source, 'ad-campaign');
});
