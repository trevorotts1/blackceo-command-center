/**
 * Item 19 (FIX-PLAN) — board visibility for the presentation engine's
 * P-U branch, its ABANDONED terminal, its parks, and its resume.
 *
 * The defects this suite pins shut:
 *   1. The P-U branch (sales page / checkout / VSL) was unmapped in the
 *      stepper: its phase ids landed in `unmapped`, which nothing renders,
 *      so an elected branch built invisibly (forever-amber). Now: elected
 *      branches get steps with real states; declined branches get NO
 *      steps and no main label waits on their phases.
 *   2. Engine terminal ABANDONED had no board surface: the producer posts
 *      terminal runs as `review`, so abandoned runs sat in review-limbo.
 *      Now the run's state.json vocabulary reaches the card payload, the
 *      phases payload, and the task-row projection (the filter's source).
 *   3. A parked run showed nothing (or raw codes). Now the card payload
 *      carries Item 10's plain-words park record — and the raw blocked
 *      reason NEVER crosses into it.
 *   4. No resume existed on the board. Now POST
 *      /api/presentations/[taskId]/resume drives the engine's own
 *      launcher resume path and reports the engine's resulting state:
 *      success and refusal both render truthfully.
 */

import './_isolated-db';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDb } from '../../src/lib/db';
import { resolveActiveCompanyId } from '../../src/lib/company';
import {
  computePhaseProgress,
  phaseElapsedSeconds,
  UPSELL_PHASE_TO_LABEL,
} from '../../src/lib/presentation-phases';
import {
  readEngineRunState,
  parkViewFromEngineState,
  engineStateIsParked,
  resolveElectionsFromIntake,
  getTaskEngineView,
} from '../../src/lib/presentation-engine-state';
import { registerPresentationRun } from '../../src/lib/presentation-run-bindings';
import { projectTaskRow, type TaskRowRaw } from '../../src/lib/board/task-row-projection';

// ── The launcher seam: the resume orchestration stays real; only the
// process spawn is stubbed, per test, through this mock.
const launcherMock = vi.hoisted(() => ({
  launch: vi.fn(),
}));
vi.mock('@/lib/presentation-engine-launcher', async (importOriginal) => {
  const orig =
    await importOriginal<typeof import('../../src/lib/presentation-engine-launcher')>();
  return { ...orig, launchEngineResume: launcherMock.launch };
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const RUN = `i19-${Date.now().toString(36)}`;
const ROOTS = fs.mkdtempSync(path.join(os.tmpdir(), `i19-roots-${RUN}-`));
process.env.PRESENTATION_RUNS_DIRS = ROOTS;

const SALES_IDS = Object.entries(UPSELL_PHASE_TO_LABEL)
  .filter(([, l]) => l === 'Sales Page')
  .map(([id]) => id);
const CHECKOUT_IDS = Object.entries(UPSELL_PHASE_TO_LABEL)
  .filter(([, l]) => l === 'Checkout')
  .map(([id]) => id);
const VSL_IDS = Object.entries(UPSELL_PHASE_TO_LABEL)
  .filter(([, l]) => l === 'Video Sales Page')
  .map(([id]) => id);

function makeRunDir(name: string): string {
  const dir = path.join(ROOTS, name);
  fs.mkdirSync(path.join(dir, 'working', 'copy'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'working', 'checkpoints'), { recursive: true });
  return dir;
}

function writeState(runDir: string, state: Record<string, unknown>): void {
  fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify(state, null, 2));
}

function writeIntake(runDir: string, intake: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(runDir, 'working', 'copy', 'intake.json'),
    JSON.stringify(intake, null, 2),
  );
}

function insertTask(
  db: ReturnType<typeof getDb>,
  row: { id: string; title: string; status: string },
): void {
  const now = new Date().toISOString();
  const workspaceId = `i19-workspace-${RUN}`;
  db.prepare('INSERT OR IGNORE INTO workspaces (id, name, slug, company_id) VALUES (?, ?, ?, ?)')
    .run(workspaceId, 'Item 19 fixture', workspaceId, resolveActiveCompanyId(db));
  db.prepare(
    `INSERT INTO tasks (id, title, description, status, priority, workspace_id, business_id, department, source, parent_task_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'medium', ?, 'default', 'presentations', 'build_deck', NULL, ?, ?)`,
  ).run(row.id, row.title, 'Deck build.', row.status, workspaceId, now, now);
}

function bindRun(taskId: string, runDir: string): void {
  fs.writeFileSync(
    path.join(runDir, 'working', 'checkpoints', 'process_manifest.json'),
    JSON.stringify({ cc_task_id: taskId, run_id: `run-${taskId}` }),
  );
  const res = registerPresentationRun({
    taskId,
    runRoot: runDir,
    companyId: resolveActiveCompanyId(getDb()),
    runId: `run-${taskId}`,
    registeredBy: 'item19-test',
  });
  expect(res.ok).toBe(true);
}

const doneActivity = (phase_id: string) => ({
  activity_type: 'phase_completed',
  metadata: { phase_id },
});
const startedActivity = (phase_id: string) => ({
  activity_type: 'status_changed',
  metadata: { phase_id },
});

// ── 1. The stepper mapping ──────────────────────────────────────────────────

describe('Item 19 — stepper: elected branches get steps with real states', () => {
  it('the manifest mapping is total: 13 branch ids + 2 shared ids', () => {
    expect(SALES_IDS.length).toBe(4);
    expect(CHECKOUT_IDS.length).toBe(3);
    expect(VSL_IDS.length).toBe(6);
  });

  it('sales/checkout elected: both steps appear, not_started, honest totals', () => {
    const r = computePhaseProgress([], [], {
      electedBranches: { salesCheckout: true, vsl: false },
    });
    expect(r.phases.map((p) => p.label)).toEqual([
      'Getting Started', 'Research', 'Script', 'Design',
      'Your Style Pick', 'Images',
      'Sales Page', 'Checkout',
      'Speaker Kit', 'Audio and Video', 'Quality Check', 'Delivery',
    ]);
    const sales = r.phases.find((p) => p.label === 'Sales Page')!;
    const checkout = r.phases.find((p) => p.label === 'Checkout')!;
    expect(sales.status).toBe('not_started');
    expect(sales.totalIds).toBe(4);
    expect(checkout.status).toBe('not_started');
    expect(checkout.totalIds).toBe(3);
    // The shared wrap-up ids join their main labels for an elected run.
    expect(r.phases.find((p) => p.label === 'Quality Check')!.totalIds).toBe(4);
    expect(r.phases.find((p) => p.label === 'Delivery')!.totalIds).toBe(7);
  });

  it('VSL elected only: VSL step appears, no sales/checkout steps', () => {
    const r = computePhaseProgress([], [], {
      electedBranches: { salesCheckout: false, vsl: true },
    });
    const labels = r.phases.map((p) => p.label);
    expect(labels).toContain('Video Sales Page');
    expect(labels).not.toContain('Sales Page');
    expect(labels).not.toContain('Checkout');
    expect(r.phases.find((p) => p.label === 'Video Sales Page')!.totalIds).toBe(6);
  });

  it('partial branch progress is in_progress with honest units; all done + receipts is done', () => {
    const partial = computePhaseProgress(
      SALES_IDS.slice(0, 3).map(doneActivity),
      [],
      { electedBranches: { salesCheckout: true, vsl: false } },
    );
    const sales = partial.phases.find((p) => p.label === 'Sales Page')!;
    expect(sales.status).toBe('in_progress');
    expect(sales.doneIds).toBe(3);
    expect(sales.totalIds).toBe(4);

    const full = computePhaseProgress(
      SALES_IDS.map(doneActivity),
      [],
      { electedBranches: { salesCheckout: true, vsl: false } },
    );
    expect(full.phases.find((p) => p.label === 'Sales Page')!.status).toBe('done');

    // Receipts gate applies to branch ids exactly like main ids: bare
    // completions without a validating receipt never flip the step done.
    const receipts: Record<string, boolean> = {};
    for (const id of SALES_IDS) receipts[id] = true;
    delete receipts['P-U-GHL-SALES'];
    const gated = computePhaseProgress(SALES_IDS.map(doneActivity), [], {
      electedBranches: { salesCheckout: true, vsl: false },
      completionReceipts: receipts,
    });
    const gatedSales = gated.phases.find((p) => p.label === 'Sales Page')!;
    expect(gatedSales.status).toBe('in_progress');
    expect(gatedSales.doneIds).toBe(3);
  });

  it('a started-but-unfinished branch step is in_progress, never a default success', () => {
    const r = computePhaseProgress([startedActivity('P-U-VSL-COPY')], [], {
      electedBranches: { salesCheckout: false, vsl: true },
    });
    const vsl = r.phases.find((p) => p.label === 'Video Sales Page')!;
    expect(vsl.status).toBe('in_progress');
    expect(vsl.doneIds).toBe(0);
  });
});

describe('Item 19 — stepper: declined branches show no phantom steps', () => {
  it('both declined: exactly the 10 main steps, main totals unchanged', () => {
    const r = computePhaseProgress([], [], {
      electedBranches: { salesCheckout: false, vsl: false },
    });
    expect(r.phases.map((p) => p.label)).toEqual([
      'Getting Started', 'Research', 'Script', 'Design', 'Your Style Pick',
      'Images', 'Speaker Kit', 'Audio and Video', 'Quality Check', 'Delivery',
    ]);
    expect(r.phases.find((p) => p.label === 'Quality Check')!.totalIds).toBe(3);
    expect(r.phases.find((p) => p.label === 'Delivery')!.totalIds).toBe(6);
  });

  it('both declined: stray P-U activity creates no step and is NOT unmapped', () => {
    const r = computePhaseProgress(
      [doneActivity('P-U-SALES-COPY'), startedActivity('P-U-GHL-VSL')],
      [],
      { electedBranches: { salesCheckout: false, vsl: false } },
    );
    expect(r.phases.length).toBe(10);
    // Mapped-but-not-applicable is not "unknown": the ids stay out of the
    // unmapped bucket, and no label waits on them.
    expect(r.unmapped).toEqual([]);
    expect(r.phases.every((p) => p.status === 'not_started')).toBe(true);
  });

  it('unknown elections and no evidence: exactly 10 steps (no invented branches)', () => {
    const r = computePhaseProgress([doneActivity('P4-COPY')], []);
    expect(r.phases.length).toBe(10);
  });

  it('unknown elections with branch evidence: the evidenced branch appears', () => {
    const r = computePhaseProgress([startedActivity('P-U-VSL-COPY')], []);
    const labels = r.phases.map((p) => p.label);
    expect(labels).toContain('Video Sales Page');
    expect(labels).not.toContain('Sales Page');
    expect(r.unmapped).toEqual([]);
    // Shared wrap-up joins Quality Check on the same evidence.
    expect(r.phases.find((p) => p.label === 'Quality Check')!.totalIds).toBe(4);
  });

  it('elapsed seconds attribute P-U rows to their branch step only when active', () => {
    const rows = [
      { run_id: 'run-1', phase_id: 'P-U-SALES-COPY', duration_s: 42 },
      { run_id: 'run-1', phase_id: 'P4-COPY', duration_s: 10 },
    ];
    const elected = phaseElapsedSeconds(rows, 'run-1', { salesCheckout: true, vsl: false });
    expect(elected['Sales Page']).toBe(42);
    expect(elected['Script']).toBe(10);
    const declined = phaseElapsedSeconds(rows, 'run-1', { salesCheckout: false, vsl: false });
    expect(declined['Sales Page']).toBeUndefined();
    expect(declined['Script']).toBe(10);
  });
});

// ── 2+3. Engine state: ABANDONED, parks, elections ─────────────────────────

const PARK_STATUS = {
  park_class: 'client_action',
  label: 'Waiting for you',
  waiting_on: 'client',
  needed: 'Connect the GoHighLevel account so the sales page can be installed',
  phase: 'P-U-GHL-SALES',
  since: '2026-10-01T10:00:00.000Z',
  recorded_at: '2026-10-01T10:05:00.000Z',
  auto_resume: false,
  by: 'presentation_job.auto_resume',
};
const RAW_REASON = 'RAW-DIAGNOSTIC ghl token 401 gate GHL-INSTALL-7 stack trace';

describe('Item 19 — engine state reads', () => {
  it('park view carries the plain-words record verbatim, never the raw reason', () => {
    const dir = makeRunDir('parked-status');
    writeState(dir, {
      job_id: 'job-parked',
      terminal: 'BLOCKED',
      blocked: { phase: 'P-U-GHL-SALES', reason: RAW_REASON, at: '2026-10-01T10:00:00.000Z' },
      park_status: PARK_STATUS,
    });
    const state = readEngineRunState(dir)!;
    expect(state.terminal).toBe('BLOCKED');
    expect(engineStateIsParked(state)).toBe(true);
    const view = parkViewFromEngineState(state)!;
    expect(view.source).toBe('park_status');
    expect(view.label).toBe('Waiting for you');
    expect(view.waiting_on).toBe('client');
    expect(view.needed).toBe(PARK_STATUS.needed);
    expect(view.phase).toBe('P-U-GHL-SALES');
    expect(view.since).toBe('2026-10-01T10:00:00.000Z');
    expect(view.auto_resume).toBe(false);
    expect(JSON.stringify(view)).not.toContain('RAW-DIAGNOSTIC');
  });

  it('a lingering park_status record does NOT re-park a resumed run', () => {
    const dir = makeRunDir('resumed-lingering');
    writeState(dir, {
      job_id: 'job-resumed',
      terminal: null,
      blocked: null,
      park_status: PARK_STATUS,
      resume_history: [{ at: '2026-10-02T09:00:00.000Z' }],
    });
    const state = readEngineRunState(dir)!;
    expect(engineStateIsParked(state)).toBe(false);
    expect(parkViewFromEngineState(state)).toBeNull();
  });

  it('pre-Item-10 blocked record: view shows phase + since, no reason text', () => {
    const dir = makeRunDir('parked-legacy');
    writeState(dir, {
      job_id: 'job-legacy',
      terminal: 'BLOCKED',
      blocked: { phase: 'P8-ASSEMBLE', reason: RAW_REASON, at: '2026-09-15T08:30:00.000Z' },
    });
    const view = parkViewFromEngineState(readEngineRunState(dir)!)!;
    expect(view.source).toBe('blocked');
    expect(view.phase).toBe('P8-ASSEMBLE');
    expect(view.since).toBe('2026-09-15T08:30:00.000Z');
    expect(view.needed).toBeNull();
    expect(JSON.stringify(view)).not.toContain('RAW-DIAGNOSTIC');
  });

  it('configuration_pending fallback: plain-words owner + next action', () => {
    const dir = makeRunDir('parked-config');
    writeState(dir, {
      job_id: 'job-config',
      terminal: 'BLOCKED',
      blocked: { phase: 'P0A-INTAKE', reason: RAW_REASON, at: '2026-09-20T12:00:00.000Z' },
      configuration_pending: {
        at: '2026-09-20T12:01:00.000Z',
        phase: 'P0A-INTAKE',
        reason: RAW_REASON,
        owner: 'the client (a one-time resource-plan answer)',
        next_action: 'answer the pending resource-plan question for the named provider',
        by: 'presentation_job.auto_resume',
      },
    });
    const view = parkViewFromEngineState(readEngineRunState(dir)!)!;
    expect(view.source).toBe('configuration_pending');
    expect(view.waiting_on).toBe('client');
    expect(view.needed).toContain('resource-plan question');
    expect(JSON.stringify(view)).not.toContain('RAW-DIAGNOSTIC');
  });

  it('ABANDONED is read as its own terminal, distinct from BLOCKED and DONE', () => {
    const dir = makeRunDir('abandoned');
    writeState(dir, { job_id: 'job-ab', terminal: 'ABANDONED' });
    const state = readEngineRunState(dir)!;
    expect(state.terminal).toBe('ABANDONED');
    expect(engineStateIsParked(state)).toBe(false);
    expect(parkViewFromEngineState(state)).toBeNull();
  });

  it('elections resolve in the engine order: capture, waiver, defaults', () => {
    const a = makeRunDir('elect-a');
    writeIntake(a, {
      pre_presentation_capture: { WANT_SALES_CHECKOUT: 'no', WANT_VSL_PAGE: 'yes' },
    });
    expect(resolveElectionsFromIntake(a)).toEqual({ salesCheckout: false, vsl: true });

    const b = makeRunDir('elect-b');
    writeIntake(b, {
      pre_presentation_capture: {},
      waivers: [{ rule: 'sales_checkout', client_request_quote: 'no upsell please' }],
    });
    // The recorded decline beats the sales default ("yes"); VSL default is "no".
    expect(resolveElectionsFromIntake(b)).toEqual({ salesCheckout: false, vsl: false });

    const c = makeRunDir('elect-c');
    writeIntake(c, { pre_presentation_capture: { WANT_SALES_CHECKOUT: true } });
    expect(resolveElectionsFromIntake(c)).toEqual({ salesCheckout: true, vsl: false });

    const d = makeRunDir('elect-d');
    expect(resolveElectionsFromIntake(d)).toBeNull();
  });
});

// ── 2+3 (routes). Card + stepper payloads carry the engine truth ───────────

describe('Item 19 — routes surface ABANDONED and the park record', () => {
  const ABANDONED_TASK = `i19-abandoned-${RUN}`;
  const PARKED_TASK = `i19-parked-${RUN}`;
  const ELECTED_TASK = `i19-elected-${RUN}`;

  beforeAll(() => {
    const db = getDb();
    insertTask(db, { id: ABANDONED_TASK, title: 'Abandoned deck', status: 'review' });
    const abDir = makeRunDir('run-abandoned');
    writeState(abDir, { job_id: 'job-ab', terminal: 'ABANDONED' });
    bindRun(ABANDONED_TASK, abDir);

    insertTask(db, { id: PARKED_TASK, title: 'Parked deck', status: 'blocked' });
    const parkDir = makeRunDir('run-parked');
    writeState(parkDir, {
      job_id: 'job-parked',
      terminal: 'BLOCKED',
      blocked: { phase: 'P-U-GHL-SALES', reason: RAW_REASON, at: '2026-10-01T10:00:00.000Z' },
      park_status: PARK_STATUS,
    });
    bindRun(PARKED_TASK, parkDir);

    insertTask(db, { id: ELECTED_TASK, title: 'Elected deck', status: 'in_progress' });
    const elDir = makeRunDir('run-elected');
    writeState(elDir, { job_id: 'job-elected', terminal: null });
    writeIntake(elDir, {
      pre_presentation_capture: { WANT_SALES_CHECKOUT: 'yes', WANT_VSL_PAGE: 'no' },
    });
    bindRun(ELECTED_TASK, elDir);
  });

  it('children payload: ABANDONED reaches the card, distinct from its review status', async () => {
    const { GET } = await import('../../src/app/api/presentations/children/route');
    const res = await GET(
      new NextRequest(`http://localhost/api/presentations/children?parent_id=${ABANDONED_TASK}`),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      parent: { status: string; engine_terminal: string | null; park_status: unknown };
    };
    expect(body.parent.status).toBe('review');
    expect(body.parent.engine_terminal).toBe('ABANDONED');
    expect(body.parent.park_status).toBeNull();
  });

  it('children payload: the parked card carries the plain-words record', async () => {
    const { GET } = await import('../../src/app/api/presentations/children/route');
    const res = await GET(
      new NextRequest(`http://localhost/api/presentations/children?parent_id=${PARKED_TASK}`),
    );
    const body = (await res.json()) as {
      parent: { engine_terminal: string | null; park_status: { label: string; needed: string; waiting_on: string } | null };
    };
    expect(body.parent.engine_terminal).toBe('BLOCKED');
    expect(body.parent.park_status?.label).toBe('Waiting for you');
    expect(body.parent.park_status?.waiting_on).toBe('client');
    expect(JSON.stringify(body.parent.park_status)).not.toContain('RAW-DIAGNOSTIC');
  });

  it('phases payload: elected run shows branch steps; engine block rides along', async () => {
    const db = getDb();
    const put = db.prepare(
      `INSERT INTO task_activities (id, task_id, activity_type, message, metadata) VALUES (?, ?, ?, ?, ?)`,
    );
    // The producer's scorecard shape: a 'completed' row whose metadata
    // carries the QC receipt for the same phase id.
    put.run(`a1-${RUN}`, ELECTED_TASK, 'completed', 'sales copy done',
      JSON.stringify({ phase_id: 'P-U-SALES-COPY', qc_gate: 'P-U-SALES-COPY', qc_passed: true }));

    const { GET } = await import('../../src/app/api/presentations/[taskId]/phases/route');
    const res = await GET(new NextRequest(`http://localhost/api/presentations/${ELECTED_TASK}/phases`), {
      params: { taskId: ELECTED_TASK },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      phases: Array<{ label: string; status: string; units_completed: number; units_total: number; receipts: unknown[] }>;
      engine: { terminal: string | null };
      unmapped: string[];
    };
    const labels = body.phases.map((p) => p.label);
    expect(labels).toContain('Sales Page');
    expect(labels).toContain('Checkout');
    expect(labels).not.toContain('Video Sales Page');
    const sales = body.phases.find((p) => p.label === 'Sales Page')!;
    expect(sales.status).toBe('in_progress');
    expect(sales.units_completed).toBe(1);
    expect(sales.units_total).toBe(4);
    expect(sales.receipts).toEqual([{ phase_id: 'P-U-SALES-COPY', verified: true }]);
    expect(body.unmapped).toEqual([]);
  });

  it('row projection: engine_terminal + park_status ride the board payload', () => {
    const row = projectTaskRow({
      id: ABANDONED_TASK,
      status: 'review',
      source: 'build_deck',
      department: 'presentations',
      parent_task_id: null,
    } as unknown as TaskRowRaw);
    expect(row.engine_terminal).toBe('ABANDONED');

    const parkedRow = projectTaskRow({
      id: PARKED_TASK,
      status: 'blocked',
      source: 'build_deck',
      department: 'presentations',
      parent_task_id: null,
    } as unknown as TaskRowRaw);
    expect(parkedRow.engine_terminal).toBe('BLOCKED');
    expect(parkedRow.park_status?.label).toBe('Waiting for you');

    // A non-presentation row pays nothing and claims nothing.
    const plain = projectTaskRow({
      id: 'some-other-task',
      status: 'backlog',
      source: null,
      department: 'general',
      parent_task_id: null,
    } as unknown as TaskRowRaw);
    expect(plain.engine_terminal).toBeNull();
    expect(plain.park_status).toBeNull();
  });

  it('getTaskEngineView: an unbound task is UNDETERMINED, never a guess', () => {
    const view = getTaskEngineView(`i19-no-such-task-${RUN}`);
    expect(view.runDir).toBeNull();
    expect(view.terminal).toBeNull();
    expect(view.park).toBeNull();
  });
});

// ── 4. The resume action ────────────────────────────────────────────────────

describe('Item 19 — resume refusals', () => {
  const OLD_DECK_TASK = `i19-old-deck-${RUN}`;

  beforeAll(() => {
    const db = getDb();
    insertTask(db, { id: OLD_DECK_TASK, title: 'Old deck', status: 'blocked' });
    const oldDir = makeRunDir('run-old-deck');
    writeState(oldDir, {
      job_id: 'job-old',
      terminal: 'BLOCKED',
      blocked: { phase: 'P4-RENDER', reason: RAW_REASON, at: '2026-10-03T09:00:00.000Z' },
      resume_history: [],
    });
    bindRun(OLD_DECK_TASK, oldDir);
  });

  async function postResume(taskId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const { POST } = await import('../../src/app/api/presentations/[taskId]/resume/route');
    const res = await POST(new NextRequest(`http://localhost/api/presentations/${taskId}/resume`, { method: 'POST' }), {
      params: { taskId },
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('a deck the old slide maker started is refused in the slide maker\'s own words', async () => {
    // This run folder has only state.json: the old engine, removed by
    // onboarding #5110. runner/engine_switch.py OLD_DECK_WORDS, word for word.
    launcherMock.launch.mockReset();
    const { status, body } = await postResume(OLD_DECK_TASK);
    expect(status).toBe(409);
    expect(body.resumed).toBe(false);
    expect(body.code).toBe('old_deck');
    expect(body.error).toBe(
      'This deck was started by the older slide maker, which is no longer installed, so it must be started again as a new deck.',
    );
    expect(launcherMock.launch).not.toHaveBeenCalled();
    const state = readEngineRunState(path.join(ROOTS, 'run-old-deck'))!;
    expect(engineStateIsParked(state)).toBe(true);
  });

  it('an unbound task refuses honestly (no run to resume)', async () => {
    const db = getDb();
    const id = `i19-unbound-${RUN}`;
    insertTask(db, { id, title: 'Unbound deck', status: 'blocked' });
    launcherMock.launch.mockReset();
    const { status, body } = await postResume(id);
    expect(status).toBe(409);
    expect(body.code).toBe('run_unbound');
    expect(launcherMock.launch).not.toHaveBeenCalled();
  });
});

describe('Item 19 — resume through the new slide maker (RUN.json runs)', () => {
  const NEW_RESUME_TASK = `i19-new-resume-${RUN}`;
  const NEW_REFUSE_TASK = `i19-new-refuse-${RUN}`;
  const NEW_DONE_TASK = `i19-new-done-${RUN}`;
  const NEW_STOPPED_TASK = `i19-new-stopped-${RUN}`;
  const NEW_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `i19-new-${RUN}-`));
  const NEW_SCRIPTS = path.join(NEW_ROOT, 'scripts');
  const newResumeDir = path.join(NEW_ROOT, 'runs', 'new-resume');
  const newRefuseDir = path.join(NEW_ROOT, 'runs', 'new-refuse');
  const newDoneDir = path.join(NEW_ROOT, 'runs', 'new-done');
  const newStoppedDir = path.join(NEW_ROOT, 'runs', 'new-stopped');
  let savedRoots: string | undefined;
  let savedScripts: string | undefined;

  beforeAll(() => {
    savedRoots = process.env.PRESENTATION_RUNS_DIRS;
    savedScripts = process.env.PRESENTATION_ENGINE_SCRIPTS_DIR;
    process.env.PRESENTATION_RUNS_DIRS = NEW_ROOT;
    // The new maker's scripts folder: the proof it carries is runner/runner.py
    // and runner/engine_switch.py (the resume door runner/doors/openclaw.py).
    fs.mkdirSync(path.join(NEW_SCRIPTS, 'runner', 'doors'), { recursive: true });
    for (const f of ['runner/runner.py', 'runner/engine_switch.py', 'runner/doors/openclaw.py']) {
      fs.writeFileSync(path.join(NEW_SCRIPTS, f), '# stub\n');
    }
    process.env.PRESENTATION_ENGINE_SCRIPTS_DIR = NEW_SCRIPTS;
    const db = getDb();
    const dirs: Array<[string, string, Record<string, unknown>]> = [
      [NEW_RESUME_TASK, newResumeDir, {
        run: `run-${NEW_RESUME_TASK}`, title: 'New parked deck', created: '2026-12-29T10:00:00-05:00',
        state: 'working_and_waiting_on_you', asked: ['deck'], mode: 'standard', models: {},
      }],
      [NEW_REFUSE_TASK, newRefuseDir, {
        run: `run-${NEW_REFUSE_TASK}`, title: 'New refused deck', created: '2026-12-29T10:05:00-05:00',
        state: 'asking', asked: ['deck'], mode: 'standard', models: {},
      }],
      [NEW_DONE_TASK, newDoneDir, {
        run: `run-${NEW_DONE_TASK}`, title: 'New finished deck', created: '2026-12-29T09:00:00-05:00',
        state: 'done', asked: ['deck'], mode: 'standard', models: {},
      }],
      [NEW_STOPPED_TASK, newStoppedDir, {
        run: `run-${NEW_STOPPED_TASK}`, title: 'New stopped deck', created: '2026-12-29T09:30:00-05:00',
        state: 'stopped_by_you', asked: ['deck'], mode: 'standard', models: {},
      }],
    ];
    for (const [taskId, dir, run] of dirs) {
      insertTask(db, { id: taskId, title: String(run.title), status: 'blocked' });
      fs.mkdirSync(path.join(dir, 'working', 'checkpoints'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'RUN.json'), JSON.stringify(run, null, 2));
      bindRun(taskId, dir);
    }
  });

  afterAll(() => {
    if (savedScripts === undefined) delete process.env.PRESENTATION_ENGINE_SCRIPTS_DIR;
    else process.env.PRESENTATION_ENGINE_SCRIPTS_DIR = savedScripts;
    if (savedRoots) process.env.PRESENTATION_RUNS_DIRS = savedRoots;
  });

  async function postResume(taskId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const { POST } = await import('../../src/app/api/presentations/[taskId]/resume/route');
    const res = await POST(new NextRequest(`http://localhost/api/presentations/${taskId}/resume`, { method: 'POST' }), {
      params: { taskId },
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('RUN.json states map onto the board engine view without inventing a value', async () => {
    // waiting on the person: parked, in the runner's own words (run_folder.py _RIGHT_NOW)
    const waiting = readEngineRunState(newResumeDir)!;
    expect(waiting.terminal).toBeNull();
    expect(engineStateIsParked(waiting)).toBe(true);
    const park = parkViewFromEngineState(waiting)!;
    expect(park.label).toBe('Waiting for your answer');
    expect(park.waiting_on).toBe('client');
    expect(park.source).toBe('park_status');
    expect(park.auto_resume).toBe(false);
    // working: running, not parked
    const workingDir = makeRunDir('run-new-working');
    fs.writeFileSync(path.join(workingDir, 'RUN.json'), JSON.stringify({ run: 'r', state: 'working' }));
    const working = readEngineRunState(workingDir)!;
    expect(working.terminal).toBeNull();
    expect(engineStateIsParked(working)).toBe(false);
    expect(parkViewFromEngineState(working)).toBeNull();
    // done and stopped_by_you are terminal for the runner (watchdog._is_terminal)
    expect(readEngineRunState(newDoneDir)!.terminal).toBe('DONE');
    expect(readEngineRunState(newStoppedDir)!.terminal).toBe('STOPPED');
  });

  it('success: a parked new run is resumed through the new maker\'s door, and the new state is read back', async () => {
    launcherMock.launch.mockReset();
    launcherMock.launch.mockImplementation(async () => {
      // The stubbed door: the runner picks the run up and it starts working.
      const run = JSON.parse(fs.readFileSync(path.join(newResumeDir, 'RUN.json'), 'utf8'));
      run.state = 'working';
      fs.writeFileSync(path.join(newResumeDir, 'RUN.json'), JSON.stringify(run, null, 2));
      return { exitCode: 0, output: 'Started the run (process 4242).' };
    });
    const interpreter = process.env.PRESENTATION_PIPELINE_INTERPRETER || 'python3';
    const { status, body } = await postResume(NEW_RESUME_TASK);
    expect(status).toBe(200);
    expect(body.resumed).toBe(true);
    const engine = body.engine as { terminal: string | null; park_status: unknown };
    expect(engine.terminal).toBeNull();
    expect(engine.park_status).toBeNull();
    expect(launcherMock.launch).toHaveBeenCalledTimes(1);
    expect(launcherMock.launch).toHaveBeenCalledWith(newResumeDir, NEW_SCRIPTS, expect.any(String));
    expect(interpreter).toBeTruthy();
    // The board task itself was NOT moved by the resume: the runner owns it.
    const row = getDb().prepare('SELECT status FROM tasks WHERE id = ?').get(NEW_RESUME_TASK) as { status: string };
    expect(row.status).toBe('blocked');
    // Put the fixture back for a re-run of this file.
    const run = JSON.parse(fs.readFileSync(path.join(newResumeDir, 'RUN.json'), 'utf8'));
    run.state = 'working_and_waiting_on_you';
    fs.writeFileSync(path.join(newResumeDir, 'RUN.json'), JSON.stringify(run, null, 2));
  });

  it('refusal: the door\'s refusal is surfaced verbatim and the park remains', async () => {
    launcherMock.launch.mockReset();
    launcherMock.launch.mockResolvedValue({
      exitCode: 1,
      output: 'The new runner could not be started: permission denied. Nothing is running.',
    });
    const { status, body } = await postResume(NEW_REFUSE_TASK);
    expect(status).toBe(409);
    expect(body.resumed).toBe(false);
    expect(body.code).toBe('launcher_refused');
    expect(body.error).toContain('The new runner could not be started');
    const engine = body.engine as { park_status: { label: string } | null };
    expect(engine.park_status).not.toBeNull();
    expect(engine.park_status!.label).toBe('Still asking you questions');
    // RUN.json on disk is untouched by the refused attempt.
    const onDisk = JSON.parse(fs.readFileSync(path.join(newRefuseDir, 'RUN.json'), 'utf8'));
    expect(onDisk.state).toBe('asking');
  });

  it('a finished new run is refused before the door is ever invoked', async () => {
    launcherMock.launch.mockReset();
    const { status, body } = await postResume(NEW_DONE_TASK);
    expect(status).toBe(409);
    expect(body.code).toBe('engine_terminal');
    expect(body.error).toContain('DONE');
    expect(launcherMock.launch).not.toHaveBeenCalled();
  });

  it('a stopped new run is refused: the runner never starts it again', async () => {
    launcherMock.launch.mockReset();
    const { status, body } = await postResume(NEW_STOPPED_TASK);
    expect(status).toBe(409);
    expect(body.code).toBe('engine_terminal');
    expect(body.error).toContain('STOPPED');
    expect(launcherMock.launch).not.toHaveBeenCalled();
  });
});
