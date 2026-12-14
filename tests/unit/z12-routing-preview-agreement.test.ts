/**
 * Z12 — the routing preview (`?dry=1`) must agree with the actual assignment.
 *
 * Drives the REAL signed ingest POST and FULL migration chain against an
 * isolated temp DB (same method as ws11-department-routing.test.ts):
 *
 *   a1  a dry run for a payload that names a specialist (`target_agent`)
 *       returns THAT specialist, not the department head — the dry-run bug
 *       (preview named the head) is gone, and preview and commit agree;
 *   a2  an explicit prohibited/unresolvable specialist holds in BOTH preview
 *       and commit (no silent fallback either way);
 *   a3  inside a department without a SOP vote gate the specialty comes from
 *       the vote's ranked LEADER (best-evidence), never from arbitrary table
 *       order — recorded in `specialty_evidence`;
 *   a4  a plain General request reports the General placement in preview and
 *       lands there on commit;
 *   a5  preview writes nothing (no task row);
 *   a6  preview and commit return the same specialty evidence for the same
 *       department payload;
 *   a7  (QC D1/D2) a bare General request previews the catch-all worker the
 *       row carries, and a held multi-job message holds every card;
 *   a8  (QC D3) a dry change-request writes no owner_message activity.
 *   a7c (QC D1b) a bare General card carries the [catch-all] routing_reason the
 *       dispatcher requires to authorize its executor.
 *   a7d (QC D2b) a two-job bare message lands both rows in the preview workspace.
 *   a8b (QC D3b) a dry change-request against an assigned card reports its executor.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

import { INTERVIEW_DEPARTMENTS, specialtiesOf } from '../../src/lib/routing/department-groups';

const root = process.env.CC_TEST_FIXTURE_ROOT!;
const WEBHOOK_SECRET = 'z12-preview-webhook-secret';
Object.assign(process.env, {
  OPENCLAW_ROOT: path.join(root, 'openclaw'),
  OPENCLAW_WORKSPACE_ROOT: root,
  WORKSPACE_BASE_PATH: root,
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
  OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
  WEBHOOK_SECRET,
});
// Deterministic: no semantic picker, so the bare-task route falls to keyword
// scoring (task text carries no department keywords) and the honest answer is
// General — which is exactly what the preview must then also report.
delete process.env.GOOGLE_API_KEY;
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.OPENAI_API_KEY;

let db: typeof import('../../src/lib/db');
let POST: typeof import('../../src/app/api/tasks/ingest/route')['POST'];

const workspaceIds: Record<string, string> = {};
const agents: Record<string, string> = {};

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb();
  POST = (await import('../../src/app/api/tasks/ingest/route')).POST;
  fs.mkdirSync(path.join(root, 'openclaw', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'openclaw', 'openclaw.json'), JSON.stringify({ agents: { list: [] } }));

  db.run("INSERT OR IGNORE INTO companies(id,name,slug) VALUES('default','Default','default')");

  function ensureWorkspace(slug: string, name = slug, departmentGroup?: string): string {
    db.run('INSERT OR IGNORE INTO workspaces(id,name,slug,company_id,department_group) VALUES(?,?,?,?,?)', [
      randomUUID(), name, slug, 'default', departmentGroup ?? null,
    ]);
    return db.queryOne<{ id: string }>('SELECT id FROM workspaces WHERE slug = ? AND company_id = ?', [slug, 'default'])!.id;
  }
  function ensureAgent(runtimeId: string, wsId: string, name: string): string {
    db.run('DELETE FROM agents WHERE openclaw_agent_id = ?', [runtimeId]);
    const agentId = randomUUID();
    db.run(
      `INSERT INTO agents(id,name,role,is_master,status,workspace_id,openclaw_agent_id) VALUES(?,?,?,?,?,?,?)`,
      [agentId, name, runtimeId, 0, 'standby', wsId, runtimeId],
    );
    return agentId;
  }

  for (const { id } of INTERVIEW_DEPARTMENTS) {
    for (const specialty of specialtiesOf(id)) {
      workspaceIds[specialty] = ensureWorkspace(specialty, specialty, id);
      agents[specialty] = ensureAgent(`dept-${specialty}`, workspaceIds[specialty], `${specialty} agent`);
    }
    const headId = id === 'general' ? 'dept-general-task' : `dept-${id}`;
    const headWs = ensureWorkspace(`head-${id}`, `Head ${id}`);
    agents[`head-${id}`] = ensureAgent(headId, headWs, `Head Of ${id}`);
  }
  // General Task — the general department's specialty AND its head runtime.
  workspaceIds['general-task'] = ensureWorkspace('general-task', 'General Task', 'general');
  agents['general-task'] = ensureAgent('dept-general-task', workspaceIds['general-task'], 'General agent');
  // The CEO catch-all (is_master) — the not-provisioned fallback lane.
  const ceoWs = ensureWorkspace('master-orchestrator', 'CEO');
  const ceoId = randomUUID();
  db.run(`INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES(?,?,?,1,'standby',?)`, [ceoId, 'CEO', 'master', ceoWs]);
  agents['ceo'] = ceoId;
});

test.after(() => { db?.closeDb(); });

async function ingest(payload: Record<string, unknown>, query = ''): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
  return POST(
    new NextRequest(`http://localhost/api/tasks/ingest${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: rawBody,
    }),
  );
}

function taskRow(id: string): { department: string | null; assigned_agent_id: string | null; workspace_id: string | null; routing_reason: string | null; dispatch_hold: number | null } | null {
  return db.queryOne(
    'SELECT department, assigned_agent_id, workspace_id, routing_reason, dispatch_hold FROM tasks WHERE id = ?',
    [id],
  ) as never;
}

interface PreviewBody {
  ok?: boolean; dry_run?: boolean; department?: string | null; specialty?: string | null;
  agent_id?: string | null; agent_name?: string | null; routed_by?: string | null;
  workspace_id?: string | null; resolved_by?: string | null; specialty_evidence?: string | null;
  hold?: string | null; company_id?: string | null;
  sop?: { id: string; slug: string | null; name: string } | null;
  reason?: string | null;
  reply_route?: { requester_channel: string | null; requester_chat_id: string | null; requester_session_key: string | null } | null;
}

// ── a1 — an explicit specialist beats the department head in BOTH doors ────
test('a1: dry run names the requested specialist even when a department is addressed; commit agrees', async () => {
  const payload = {
    title: 'have the paid-ads specialist rebuild the funnel brief',
    department_slug: 'marketing-growth',
    target_agent: 'paid-advertisement agent',
    idempotency_key: randomUUID(),
  };
  const dry = await ingest({ ...payload }, '?dry=1');
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.equal(dryBody.dry_run, true);
  assert.equal(dryBody.agent_id, agents['paid-advertisement'], 'preview names the SPECIALIST, never the head');
  assert.equal(dryBody.routed_by, 'owner-direct');

  const res = await ingest({ ...payload }, '');
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_id?: string };
  const row = taskRow(body.task_id!);
  assert.equal(row!.assigned_agent_id, agents['paid-advertisement'], 'commit assigns the same specialist');
  // The dry run and the commit report the same agent.
  assert.equal(dryBody.agent_id, row!.assigned_agent_id, 'preview and commit agree on the executor');
});

// ── a2 — a prohibited/unresolvable specialist HOLDS in both doors ─────────
test('a2: an explicit unresolvable specialist holds; the preview carries the same hold and no agent', async () => {
  const payload = {
    title: 'have the retired contractor do it',
    department_slug: 'marketing-growth',
    target_agent: 'no-such-person-anywhere',
    idempotency_key: randomUUID(),
  };
  const dry = await ingest({ ...payload }, '?dry=1');
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.equal(dryBody.agent_id ?? null, null, 'preview does NOT fall through to the head');
  assert.ok(dryBody.hold, 'preview reports the hold');

  const res = await ingest({ ...payload, idempotency_key: randomUUID() }, '');
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_id?: string };
  const row = taskRow(body.task_id!);
  assert.equal(row!.assigned_agent_id ?? null, null, 'commit holds unassigned too');
  assert.equal(row!.dispatch_hold, 1, 'committed hold is flagged');
});

// ── a3 — no vote gate: the specialty comes from ranked evidence, recorded ──
test('a3: a multi-specialty department records its specialty evidence and keeps the head', async () => {
  const res = await ingest({
    title: 'paid advertisement budget review for the quarter',
    department_slug: 'marketing-growth',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as {
    task_id?: string; specialty?: string; specialty_evidence?: string; agent_id?: string; routed_by?: string;
  };
  assert.ok(specialtiesOf('marketing-growth').includes(body.specialty ?? ''), 'a specialty inside the department');
  // Evidence is recorded for the door it came through: a measurable vote/leader
  // when the box has an SOP index, or honestly "none" (deterministic placement)
  // on a fixture with no embedding provider — never an invented vote.
  assert.ok(
    ['vote', 'leader', 'only', 'none'].includes(body.specialty_evidence ?? ''),
    `evidence states how the specialty was chosen, got ${body.specialty_evidence}`,
  );
  assert.equal(body.routed_by, 'department');
  assert.equal(body.agent_id, agents['head-marketing-growth'], 'the head answered');

  // Same payload through the preview: same specialty, same evidence, same agent.
  const dry = await ingest({ title: 'paid advertisement budget review for the quarter', department_slug: 'marketing-growth' }, '?dry=1');
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.equal(dryBody.specialty, body.specialty, 'preview and commit agree on the specialty');
  assert.equal(dryBody.specialty_evidence, body.specialty_evidence, 'preview and commit agree on the evidence');
  assert.equal(dryBody.agent_id, body.agent_id, 'preview and commit agree on the executor');
});

// ── a4 — a plain General request: preview says General, commit lands there ─
test('a4: a bare, unkeyed request reports General in preview and lands there on commit', async () => {
  const dry = await ingest({ title: 'please take care of the odd errand z12-a4' }, '?dry=1');
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.equal(dryBody.department ?? null, null, 'no department tag was asked for');
  // The workspace the preview names is the General Task lane (the auto-route
  // fell through to the general fallback — no confident keyword match here).
  assert.equal(dryBody.workspace_id, workspaceIds['general-task'], 'preview names the General placement');

  const res = await ingest({ title: 'please take care of the odd errand z12-a4', idempotency_key: randomUUID() }, '');
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_id?: string; workspace_id?: string };
  assert.equal(body.workspace_id, workspaceIds['general-task'], 'commit lands in the same General lane');
  assert.equal(dryBody.workspace_id, body.workspace_id, 'preview and commit agree on the workspace');
});

test('a5: a dry run leaves no task row behind', async () => {
  const before = db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n;
  const dry = await ingest({ title: 'z12 a5 nothing written', department_slug: 'sales-partnerships' }, '?dry=1');
  assert.equal(dry.status, 200);
  const after = db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n;
  assert.equal(after, before, 'dry run wrote a task row');
  const stray = db.queryOne<{ id: string }>("SELECT id FROM tasks WHERE title = 'z12 a5 nothing written'");
  assert.equal(stray, undefined, 'dry run left a card');
});

// ── a7 — bare General: preview names the catch-all worker the row carries ──
test('a7: a bare General request previews the worker the commit assigns (QC D1)', async () => {
  const dry = await ingest({ title: 'please take care of the odd errand z12-a7' }, '?dry=1');
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.ok(dryBody.agent_id, 'preview names the catch-all/General worker, not null');
  assert.equal(dryBody.company_id, 'default');
  assert.ok('reply_route' in dryBody, 'preview carries the reply route (B3)');
  assert.ok('sop' in dryBody, 'preview carries the SOP field (B3)');

  const res = await ingest({ title: 'please take care of the odd errand z12-a7', idempotency_key: randomUUID() }, '');
  assert.equal(res.status, 201);
  const body = (await res.json()) as { task_id?: string; agent_id?: string | null };
  const row = taskRow(body.task_id!);
  assert.equal(dryBody.agent_id, row!.assigned_agent_id, 'preview executor == row executor');
  assert.equal(body.agent_id, row!.assigned_agent_id, '201 executor == row executor');
});

// ── a7b — a held multi-job message holds EVERY card (QC D2) ────────────────
test('a7b: a held specialist on a two-job message holds both cards unassigned', async () => {
  const payload = {
    message: 'Reorder printer toner for the office and schedule the carpet cleaning for Monday.',
    target_agent: 'no-such-person-anywhere',
  };
  const dry = await ingest({ ...payload }, '?dry=1');
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.equal(dryBody.agent_id ?? null, null, 'preview holds with no agent');
  assert.ok(dryBody.hold, 'preview reports the hold');

  const res = await ingest({ ...payload, idempotency_key: randomUUID() }, '');
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_ids?: string[] };
  assert.ok(body.task_ids && body.task_ids.length >= 2, 'two jobs, two cards');
  for (const id of body.task_ids!) {
    const row = taskRow(id);
    assert.equal(row!.assigned_agent_id ?? null, null, 'held card is unassigned');
    assert.equal(row!.dispatch_hold, 1, 'held card carries dispatch_hold');
  }
});

// ── a7c — the bare-General row carries its [catch-all] reason (QC D1b) ─────
test('a7c: a bare General card is stamped with the catch-all routing_reason', async () => {
  const res = await ingest({ title: 'please take care of the odd errand z12-a7c', idempotency_key: randomUUID() }, '');
  assert.equal(res.status, 201);
  const body = (await res.json()) as { task_id?: string };
  const row = taskRow(body.task_id!);
  assert.match(row!.routing_reason ?? '', /^\[catch-all\]/, 'card must carry the reason GUARD 2 reads to authorize a master executor');
});

// ── a7d — split rows land in the preview workspace (QC D2b) ────────────────
test('a7d: a two-job bare message lands both rows in the preview workspace', async () => {
  const payload = { message: 'Reorder printer toner for the office and schedule the carpet cleaning for Monday.' };
  const dry = await ingest({ ...payload }, '?dry=1');
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.ok(dryBody.agent_id, 'preview names the catch-all worker');

  const res = await ingest({ ...payload, idempotency_key: randomUUID() }, '');
  assert.equal(res.status, 201);
  const body = (await res.json()) as { task_ids?: string[]; workspace_id?: string };
  assert.ok(body.task_ids && body.task_ids.length >= 2, 'two jobs, two cards');
  assert.equal(body.workspace_id, dryBody.workspace_id, '201 workspace == preview workspace');
  for (const id of body.task_ids!) {
    const row = taskRow(id);
    assert.equal(row!.workspace_id, dryBody.workspace_id, 'row workspace == preview workspace');
    assert.equal(row!.assigned_agent_id, dryBody.agent_id, 'row executor == preview executor');
    assert.match(row!.routing_reason ?? '', /^\[catch-all\]/, 'split row carries the catch-all reason too');
  }
});

// ── a8 — a dry change-request writes no activity row (QC D3) ───────────────
test('a8: a dry change-request preview writes no owner_message activity', async () => {
  // Seed a card the change request can name.
  const seed = await ingest({ title: 'Webinar date z12-a8', idempotency_key: randomUUID() }, '');
  assert.equal(seed.status, 201);
  const before = db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM task_activities')!.n;
  const dry = await ingest(
    { message: 'Can you change the webinar date to the 15th? I think that works better.' },
    '?dry=1',
  );
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.equal(dryBody.dry_run, true, 'preview-shaped body, not the commit body');
  const after = db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM task_activities')!.n;
  assert.equal(after, before, 'dry change-request wrote an activity row');
});

// ── a8b — the change-request preview reports the card's executor (QC D3b) ───
test('a8b: a dry change-request against an assigned card reports its executor', async () => {
  const seeded = await ingest({ title: 'Webinar date z12-a8b', department_slug: 'sales-partnerships', idempotency_key: randomUUID() }, '');
  assert.equal(seeded.status, 201);
  const seededBody = (await seeded.json()) as { task_id?: string };
  const seededRow = taskRow(seededBody.task_id!);
  assert.ok(seededRow!.assigned_agent_id, 'seeded card is assigned');

  const dry = await ingest(
    { message: 'Can you change the webinar date z12-a8b to the 15th? I think that works better.' },
    '?dry=1',
  );
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as PreviewBody;
  assert.equal(dryBody.task_id ?? (dryBody as { task_id?: string }).task_id, seededBody.task_id, 'preview names the seeded card');
  assert.equal(dryBody.agent_id, seededRow!.assigned_agent_id, 'preview reports the card real executor, not null');
});
