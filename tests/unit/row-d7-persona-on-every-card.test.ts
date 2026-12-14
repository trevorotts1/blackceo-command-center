/**
 * ROW D7 — every non-mechanical card carries a persona.
 *
 * THE ORDER (Trevor, Dec 8): every non-mechanical card carries a persona.
 * THE AUDIT (spec row 35): 24 of the last 50 finished cards had one; the other
 * 26 were never classified. Classified here, against a fixture built with the
 * SAME code paths the live box ran (no fixtures assumed):
 *
 *   • 25 of the 26 were `source='ad-campaign'` Skill 48/75 stage cards. They are
 *     inserted by a DIRECT INSERT (createAdCampaign), are engine-owned and never
 *     board-dispatched, so neither create-time selection nor the dispatch-time
 *     heal gate ever ran on them → persona_id NULL, persona_reason NULL.
 *   • 1 was a content card whose blend selection returned no bundle. It stays
 *     held (delivery needs the bundle) but must carry its logged reason.
 *
 * WHAT THIS SUITE PINS (fails on main, passes on the branch):
 *   (d1) createAdCampaign pins a persona on EVERY card it inserts, with
 *        persona_fallback=1 and a reason — including the epic and the stages.
 *   (d2) the pin prefers the department sticky lead and falls back to the house
 *        voice, matching deriveDepartmentDefaultPersona's tiers.
 *   (d3) migration 190 backfills HISTORICAL ad-campaign cards that already sat
 *        persona-less (the 25 measured on the live box) and is idempotent.
 *   (d4) migration 190 never touches a card that already has a persona, and
 *        never re-stamps a card on a second run.
 *   (d5) the invariant: in a board built through the real paths, zero
 *        non-mechanical cards remain persona-less without a logged reason.
 *
 *   node --import tsx --test tests/unit/row-d7-persona-on-every-card.test.ts
 */
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
delete process.env.CC_OPERATOR_CHAT_ID;

import './_isolated-db'; // MUST be the first DB-reaching import (C8 guard).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getDb, run, queryOne, queryAll } from '../../src/lib/db';
import { createAdCampaign, AD_CAMPAIGN_SOURCE } from '../../src/lib/ad-campaigns';
import { migrations } from '../../src/lib/db/migrations';
import { DEFAULT_PERSONA_FALLBACK } from '../../src/lib/persona-selector';

getDb(); // run the full migration chain (persona_*, events, campaigns, tasks).

interface Fixture {
  company: string;
  workspace: string;
}

function fixture(): Fixture {
  const company = randomUUID();
  const workspace = randomUUID();
  const now = new Date().toISOString();
  run('INSERT INTO companies(id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?)', [
    company,
    'D7 Fixture Co',
    company,
    now,
    now,
  ]);
  run(
    'INSERT INTO workspaces(id,slug,name,company_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    [workspace, workspace, 'General Task', company, now, now],
  );
  return { company, workspace };
}

function campaign(f: Fixture, department = 'marketing'): string {
  const jobId = `d7-${randomUUID()}`;
  createAdCampaign({
    job_id: jobId,
    show_name: 'D7 Fixture Show',
    workspace: f.workspace,
    department,
  });
  return jobId;
}

function cards(jobId: string) {
  return queryAll<{
    id: string;
    stage_slug: string;
    persona_id: string | null;
    persona_name: string | null;
    persona_fallback: number | null;
    persona_reason: string | null;
    source: string | null;
  }>(
    'SELECT id, stage_slug, persona_id, persona_name, persona_fallback, persona_reason, source FROM tasks WHERE campaign_id = ?',
    [jobId],
  );
}

// ── d1 — every card createAdCampaign inserts carries a persona ───────────────

test('[d1] every ad-run card is created WITH a persona (epic + every stage)', () => {
  const f = fixture();
  const jobId = campaign(f);

  const rows = cards(jobId);
  assert.ok(rows.length >= 2, 'epic + at least one stage card');
  for (const row of rows) {
    assert.ok(row.persona_id, `card ${row.stage_slug} must carry a persona_id`);
    assert.ok(row.persona_name, `card ${row.stage_slug} must carry a persona_name`);
    assert.equal(row.persona_fallback, 1, `card ${row.stage_slug} must be flagged persona_fallback=1`);
    assert.ok(row.persona_reason, `card ${row.stage_slug} must carry a logged reason`);
    assert.equal(row.source, AD_CAMPAIGN_SOURCE, 'source unchanged (F9)');
  }

  const pinned = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks WHERE campaign_id = ? AND persona_fallback = 1`,
    [jobId],
  )!;
  assert.equal(pinned.n, rows.length, 'every card is flagged persona_fallback=1');
});

// ── d2 — the pin uses the same tiers as the rest of the board ───────────────

test('[d2] the pin prefers the department sticky lead, else the house voice', () => {
  const f = fixture();
  // Z08 D6: this suite's shared DB accumulates several real companies (one per
  // fixture above), and with no persona catalog an unprovable sticky must NOT
  // answer — so the sticky here is pinned through the company's own catalog
  // context, the provable path. The single-company behaviour (empty catalog
  // accepts the sticky) stays covered by the d1 house-voice cards above when
  // this file runs alone; D6 in z08-company-bound-selection.test.ts pins the
  // multi-company fall-through.
  const savedCtx = process.env.MC_PERSONA_COMPANY_CONTEXTS_JSON;
  const ctxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'd7-persona-ctx-'));
  try {
    const configPath = path.join(ctxRoot, 'company.json');
    fs.writeFileSync(configPath, JSON.stringify({ company_id: f.company, company_slug: f.company }));
    const catalogPath = path.join(ctxRoot, 'persona-categories.json');
    fs.writeFileSync(catalogPath, JSON.stringify({ personas: { 'd7-sticky-lead': {} } }));
    process.env.MC_PERSONA_COMPANY_CONTEXTS_JSON = JSON.stringify({
      [f.company]: { companyRoot: ctxRoot, companyConfig: configPath, companySlug: f.company, personaCatalog: catalogPath },
    });
    run(
      `INSERT INTO persona_assignment (department_id, task_category, persona_id, persona_name, persona_mode, last_assigned_at)
       VALUES ('marketing', 'general', 'd7-sticky-lead', 'D7 Sticky Lead', 'leadership', ?)`,
      [new Date().toISOString()],
    );
    const withSticky = cards(campaign(f));
    for (const row of withSticky) {
      assert.equal(row.persona_id, 'd7-sticky-lead', 'sticky lead wins when its company catalog names it');
    }

    // A different department with no history falls to the house-voice constant.
    const other = cards(campaign(f, 'no-history-dept'));
    for (const row of other) {
      assert.equal(row.persona_id, DEFAULT_PERSONA_FALLBACK, 'house voice when the department has no history');
    }
  } finally {
    if (savedCtx === undefined) delete process.env.MC_PERSONA_COMPANY_CONTEXTS_JSON;
    else process.env.MC_PERSONA_COMPANY_CONTEXTS_JSON = savedCtx;
    try { fs.rmSync(ctxRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// ── d3 / d4 — the historical backfill (the 25 measured on the live box) ─────

function rollbackAndStampHistory(): void {
  // Simulate the pre-fix board: cards inserted persona-less, exactly as
  // createAdCampaign did before this change.
  run(`DELETE FROM events WHERE type = 'persona_fallback'`);
  run(
    `UPDATE tasks SET persona_id = NULL, persona_name = NULL, persona_mode = NULL,
            persona_reason = NULL, persona_fallback = 0
      WHERE source = ?`,
    [AD_CAMPAIGN_SOURCE],
  );
}

function runMigration190(): void {
  const m = migrations.find((x) => x.id === '190');
  assert.ok(m, 'migration 190 must exist');
  // getDb() is the raw better-sqlite3 handle the runner passes to up().
  (m!.up as (db: unknown) => void)(getDb());
}

test('[d3] migration 190 backfills historical persona-less ad cards and is idempotent', () => {
  const f = fixture();
  const jobId = campaign(f);
  rollbackAndStampHistory();
  const before = cards(jobId);
  assert.ok(before.length > 0);
  assert.ok(before.every((r) => !r.persona_id), 'precondition: every card is persona-less, as on the live box');

  runMigration190();
  const after = cards(jobId);
  for (const row of after) {
    assert.ok(row.persona_id, `[d3] card ${row.stage_slug} must be stamped by 190`);
    assert.equal(row.persona_fallback, 1);
    assert.ok(row.persona_reason);
  }

  // Idempotent: a second run changes nothing.
  const snapshot = JSON.stringify(cards(jobId));
  runMigration190();
  assert.equal(JSON.stringify(cards(jobId)), snapshot, '[d3] a second run must be a no-op');
});

test('[d4] migration 190 never touches a card that already has a persona', () => {
  const f = fixture();
  const jobId = campaign(f);
  const one = cards(jobId)[0];
  run(`UPDATE tasks SET persona_id = 'client-chosen', persona_name = 'Client Chosen', persona_fallback = 0 WHERE id = ?`, [one.id]);

  runMigration190();
  const row = cards(jobId).find((r) => r.id === one.id)!;
  assert.equal(row.persona_id, 'client-chosen', '[d4] an existing pin is never overwritten');
  assert.equal(row.persona_fallback, 0, '[d4] the audit flag of an existing pin is untouched');
});

// ── d5 — the invariant this whole order is about ────────────────────────────

test('[d5] zero non-mechanical cards are persona-less without a logged reason', () => {
  const f = fixture();
  campaign(f);
  // A content card held for a bundle: persona_id stays NULL BY DESIGN (delivery
  // needs the bundle); it must still carry a reason — migration 190 stamps the
  // evidence-backed one.
  const heldId = randomUUID();
  const now = new Date().toISOString();
  run(
    `INSERT INTO tasks (id, title, description, status, department, workspace_id, source, created_at, updated_at)
     VALUES (?, 'write a launch email', 'q3 launch', 'backlog', 'marketing', ?, NULL, ?, ?)`,
    [heldId, f.workspace, now, now],
  );
  run(
    `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, 'persona_blend_missing', ?, ?, ?)`,
    [randomUUID(), heldId, 'requested --blend but the selector returned NO bundle', now],
  );
  runMigration190();

  const naked = queryAll<{ id: string; source: string | null }>(
    `SELECT id, source FROM tasks
      WHERE (persona_id IS NULL OR persona_id = '')
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = tasks.id AND e.type = 'persona_governance')
        AND (persona_reason IS NULL OR persona_reason = '')`,
  );
  assert.deepEqual(
    naked.map((r) => [r.id, r.source]),
    [],
    '[d5] every non-mechanical card carries a persona OR a logged reason',
  );

  const held = queryOne<{ persona_id: string | null; persona_reason: string | null }>(
    'SELECT persona_id, persona_reason FROM tasks WHERE id = ?',
    [heldId],
  )!;
  assert.equal(held.persona_id, null, 'a held content card keeps persona_id NULL by design');
  assert.match(String(held.persona_reason), /persona bundle/, 'and carries its logged reason');
});
