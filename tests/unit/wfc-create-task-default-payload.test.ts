/**
 * WFC F-18 (BLOCKER I-01 / I-17) — "New Task" works again, and the Department
 * picker stores a real specialty.
 *
 * Locks the five changes in FABLE-FIX-PLAN-20261205.md F-18:
 *   1. TaskModal.handleSubmit sends `department: form.department || undefined`.
 *   2. CreateTaskSchema.department is `.optional().nullable()` and POST treats
 *      null exactly like an absent key (protects open browser tabs running the
 *      old form).
 *   3. POST /api/tasks applies the department rule: a department id with one
 *      team resolves to it; with more than one, the value is CLEARED and the
 *      router picks inside that department's teams (WFC P-02 — before P-02 this
 *      door 422'd; intake still does).
 *   5. UpdateTaskSchema.department + the PATCH handler carry the same rule.
 *
 * FAIL-FIRST / NEGATIVE CONTROL: with change 2 reverted (schema
 * `.optional()` only), the `department: null` case below returns 400
 * "Validation failed" and this file fails.
 *
 * Strategy mirrors tests/unit/create-task-null-fields.test.ts: isolated temp
 * DB, seed the workspace(s), invoke the REAL route handlers — never a mock.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

// ── Isolated DB (set BEFORE @/lib/db / the route modules are imported) ──────
const TMP_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'bc-wfc-f18-payload-')),
  'mission-control.test.db',
);
process.env.DATABASE_PATH = TMP_DB;
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
process.env.MC_API_TOKEN = 'wfc-f18-fixture-only';
process.env.MC_INSTALLATION_ID = 'wfc-f18-fixture';
process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  localhost: {
    tenantId: 'wfc-f18',
    companyId: 'default',
    kind: 'self',
    installationId: 'wfc-f18-fixture',
  },
});
// No embedding keys → SOP auto-suggest / persona selection stay on their
// deterministic, network-free fallback paths.
delete process.env.OPENAI_API_KEY;
delete process.env.GOOGLE_API_KEY;
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
delete process.env.GEMINI_API_KEY;

const RUN_ID = Math.random().toString(36).slice(2, 10);

type DbModule = typeof import('../../src/lib/db');
let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let closeDb: DbModule['closeDb'];

type ListRouteModule = typeof import('../../src/app/api/tasks/route');
let POST: ListRouteModule['POST'];
type DetailRouteModule = typeof import('../../src/app/api/tasks/[id]/route');
let PATCH: DetailRouteModule['PATCH'];

const AUTH = { 'content-type': 'application/json', host: 'localhost', authorization: 'Bearer wfc-f18-fixture-only' };

function post(body: Record<string, unknown>): Promise<Response> {
  const req = new NextRequest('http://localhost/api/tasks', {
    method: 'POST',
    headers: AUTH,
    body: JSON.stringify(body),
  });
  return POST(req) as unknown as Promise<Response>;
}

function patch(id: string, body: Record<string, unknown>): Promise<Response> {
  const req = new NextRequest(`http://localhost/api/tasks/${id}`, {
    method: 'PATCH',
    headers: AUTH,
    body: JSON.stringify(body),
  });
  return PATCH(req, { params: Promise.resolve({ id }) }) as unknown as Promise<Response>;
}

/**
 * The EXACT payload TaskModal.handleSubmit() sends for a brand-new task with
 * every field at its default: assigned_agent_id/due_date explicit null,
 * workspace_id omitted (no workspaceId prop), and — after change 1 — NO
 * `department` key at all (it was `department: null` before).
 */
function defaultModalPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: `Untitled task ${RUN_ID}-${Math.random().toString(36).slice(2, 6)}`,
    description: '',
    priority: 'medium',
    status: 'backlog',
    assigned_agent_id: null,
    due_date: null,
    ...overrides,
  };
}

test.before(async () => {
  const db = (await import('../../src/lib/db')) as DbModule;
  run = db.run;
  queryOne = db.queryOne;
  closeDb = db.closeDb;
  db.getDb(); // runs the full migration chain against the temp DB

  const now = new Date().toISOString();
  run(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
    [now, now],
  );
  // Real workspace rows the picker/route resolve against.
  for (const [id, slug, name] of [
    ['marketing', 'marketing', 'Marketing'],
    ['sales', 'sales', 'Sales'],
    ['personal-assistant', 'personal-assistant', 'Personal Assistant'],
  ] as const) {
    run(
      `INSERT OR IGNORE INTO workspaces (id, slug, name, icon, company_id, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, '📋', 'default', 1, ?, ?)`,
      [id, slug, name, now, now],
    );
  }

  POST = ((await import('../../src/app/api/tasks/route')) as ListRouteModule).POST;
  PATCH = ((await import('../../src/app/api/tasks/[id]/route')) as DetailRouteModule).PATCH;
});

test.after(() => {
  try {
    if (typeof closeDb === 'function') closeDb();
  } catch {
    /* best-effort */
  }
  try {
    fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

// ── 1. The exact default "New Task" payload (no department key) → 201 ───────
test('[F-18] default New Task payload (TaskModal post-fix shape) creates the task → 201', async () => {
  const res = await post(defaultModalPayload());
  const bodyText = await res.clone().text();
  assert.equal(res.status, 201, `expected 201, got ${res.status}. Body: ${bodyText}`);
  const body = (await res.json()) as { id: string; department: string | null };
  assert.equal(body.department, null, 'no department chosen → stored NULL (route automatically)');
  assert.ok(queryOne<{ id: string }>('SELECT id FROM tasks WHERE id = ?', [body.id]));
});

// ── 2. `department: null` (an open browser tab running the OLD form) → 201 ──
//     NEGATIVE CONTROL: revert change 2 (drop `.nullable()`) → this 400s.
test('[F-18] department:null from an open pre-fix tab is treated as absent → 201', async () => {
  const res = await post(defaultModalPayload({ department: null }));
  const bodyText = await res.clone().text();
  assert.equal(res.status, 201, `expected 201, got ${res.status}. Body: ${bodyText}`);
  const body = (await res.json()) as { id: string; department: string | null };
  assert.equal(body.department, null);
});

// ── 3. A multi-specialty department id is never STORED (WFC P-02 contract) ──
// F-18 refused it 422 at this door; P-02 (must-fix R-02) moves the one shared
// rule into createTaskCore and CLEARS the name instead, so a plain create can
// never fail on a picker value and the router picks inside the department's
// teams. Intake keeps the 422 (wfc-cc04-parent-identifier-refusal.test.ts).
test('[F-18/P-02] multi-specialty department id is cleared, never persisted', async () => {
  const res = await post(defaultModalPayload({ department: 'marketing-growth' }));
  const bodyText = await res.clone().text();
  assert.equal(res.status, 201, `expected 201, got ${res.status}. Body: ${bodyText}`);
  const body = (await res.json()) as { id: string; department: string | null };
  assert.notEqual(body.department, 'marketing-growth');
  const row = queryOne<{ department: string | null }>('SELECT department FROM tasks WHERE id = ?', [body.id]);
  assert.notEqual(row?.department, 'marketing-growth', 'a whole-department value is never persisted');
  if (row?.department !== null) {
    assert.ok(
      ['marketing', 'communications', 'social-media', 'paid-advertisement'].includes(row!.department!),
      `a stored value must be one of marketing-growth's teams, got "${row!.department}"`,
    );
  }
});

// ── 4. A real specialty → 201 and STORED as that specialty ──────────────────
test('[F-18] a specialty stores as itself → 201 and tasks.department is that specialty', async () => {
  const res = await post(defaultModalPayload({ department: 'marketing' }));
  const bodyText = await res.clone().text();
  assert.equal(res.status, 201, `expected 201, got ${res.status}. Body: ${bodyText}`);
  const body = (await res.json()) as { id: string; department: string | null };
  assert.equal(body.department, 'marketing');
  const row = queryOne<{ department: string | null }>('SELECT department FROM tasks WHERE id = ?', [body.id]);
  assert.equal(row?.department, 'marketing');
});

// ── 4b. A department id with exactly ONE specialty resolves to that specialty
test('[F-18] a single-specialty department id resolves to its specialty → 201', async () => {
  for (const [departmentId, specialty] of [
    ['sales-partnerships', 'sales'],
    ['personal-assistance', 'personal-assistant'],
  ] as const) {
    const res = await post(defaultModalPayload({ department: departmentId }));
    const bodyText = await res.clone().text();
    assert.equal(res.status, 201, `${departmentId}: expected 201, got ${res.status}. Body: ${bodyText}`);
    const body = (await res.json()) as { id: string; department: string | null };
    assert.equal(body.department, specialty, `${departmentId} must store as ${specialty}`);
  }
});

// ── 4c. A custom team identity (not one of the ten) stores as given ─────────
test('[F-18] a custom-team identity stores as given → 201', async () => {
  const res = await post(defaultModalPayload({ department: 'client-success-team' }));
  const bodyText = await res.clone().text();
  assert.equal(res.status, 201, `expected 201, got ${res.status}. Body: ${bodyText}`);
  const body = (await res.json()) as { department: string | null };
  assert.equal(body.department, 'client-success-team');
});

// ── 5. Edit with a new specialty → stored ──────────────────────────────────
// F-18 refused a multi-specialty id 422 here; P-02's one shared rule CLEARS it
// on edit too (resolveTaskDepartmentName), so the ten-department name can never
// reach tasks.department from any door. Intake still 422s (CC-04).
test('[F-18/P-02] PATCH with a new specialty stores it; a whole department is cleared, never stored', async () => {
  const created = await post(defaultModalPayload({ department: 'marketing' }));
  assert.equal(created.status, 201);
  const { id } = (await created.json()) as { id: string };

  const edited = await patch(id, { department: 'video' });
  const editedText = await edited.clone().text();
  assert.equal(edited.status, 200, `expected 200, got ${edited.status}. Body: ${editedText}`);
  const editedBody = (await edited.json()) as { department: string | null };
  assert.equal(editedBody.department, 'video');
  const row = queryOne<{ department: string | null }>('SELECT department FROM tasks WHERE id = ?', [id]);
  assert.equal(row?.department, 'video', 'the specialty edit is persisted');

  const cleared = await patch(id, { department: 'creative-media' });
  const clearedText = await cleared.clone().text();
  assert.equal(cleared.status, 200, `expected 200, got ${cleared.status}. Body: ${clearedText}`);
  const afterClear = queryOne<{ department: string | null }>('SELECT department FROM tasks WHERE id = ?', [id]);
  assert.notEqual(afterClear?.department, 'creative-media', 'a whole-department edit is never persisted');
});
