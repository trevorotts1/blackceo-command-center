/**
 * WFC P-08 — the review's double-routing examples, through the REAL routing
 * code (FABLE-PERSONA-ROUTING-REVIEW-20261205 sections 3c and 3d).
 *
 * Offline: network denied; departments and SOPs are passed in memory; the
 * keyword picker runs ALONE (`order: ['keyword']`, `tail: []`), so General
 * Task here can only come from the picker being UNSURE — never from the
 * semantic/model tail. No keys, no DB, no provider.
 *
 * The rows this pins, each of which was a confident-wrong answer before the
 * P-06 / F-22 / P-02 wave landed:
 *
 *  1. "Legal contract question" (3c): "contract" is a Sales keyword and a
 *     Legal keyword, so the two tie. Before R-07 the tie was settled by list
 *     order and reported as a confident `sales` pick. Now a tie is a tie:
 *     General Task, and the note names BOTH departments.
 *  2. "Bookkeeping" (3c): zero hits before P-06 — General Task. Now Billing /
 *     Finance's keyword list carries bookkeep / reconcil / bank statement /
 *     payroll, and the real picker routes the request there.
 *  3. marketing-growth / finance-legal / creative-media (3d): 0 procedures
 *     before. P-02 clears a multi-team department name off the task and limits
 *     the router to that department's teams; the picked team then resolves a
 *     non-empty SOP pool. This test walks that exact path and requires the
 *     pick to be INSIDE the department's teams.
 *  4. candle-wholesale (3c/3d): a client-created team is `custom` in BOTH
 *     registries (F-22's one resolver) and keeps procedures for its own team.
 *  5. "Handle this for me please" (3c): General Task — the catch-all is
 *     unchanged by any of the above.
 *
 * FAIL-FIRST: against 87c86551 (pre-P-02/P-06), row 1 returns `sales` and
 * row 3's helper is absent / its pools are 0.
 */
import '../setup/no-owner-telegram';
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';

import { pickDepartment } from '../../src/lib/routing/department-router';
import { DEFAULT_DEPARTMENTS, departmentGroupOf } from '../../src/lib/routing/departments.config';
import { departmentOf } from '../../src/lib/routing/department-groups';
import { resolveEligibleSops } from '../../src/lib/sops';
import { STARTER_SOPS } from '../../src/lib/sops-seed';
// Namespace import on purpose: the pre-P-02 tree has no
// `resolveTaskDepartmentName`, and the negative control must fail on the
// assertion that says so, not on a module-load SyntaxError that hides every
// other row.
import * as tasksModule from '../../src/lib/tasks';

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('P-08 routing fixture forbids network');
};
test.after(() => {
  globalThis.fetch = originalFetch;
});

/** The shipped starter SOPs in the row shape `resolveEligibleSops` reads. */
const STARTER_POOL = STARTER_SOPS.map((sop, index) => ({
  id: `seed-${index}`,
  name: sop.name,
  slug: sop.slug,
  description: sop.description,
  version: 1,
  department: sop.department,
  steps: '[]',
  created_at: '',
  updated_at: '',
}));

function pick(title: string, departments = DEFAULT_DEPARTMENTS) {
  return pickDepartment({ title, priority: 'medium' }, [...departments], {
    order: ['keyword'],
    tail: [],
  });
}

test('3c: a legal contract question never settles its Sales/Legal tie by list order', async () => {
  // "contract" + "deal" reads Sales; "contract" + "clause" reads Legal: a true
  // two-way tie. The pre-R-07 picker answered `sales` (sort order) and called
  // it confident.
  const answer = await pick('Review the contract clause and the deal');
  assert.equal(answer.method, 'general', answer.note);
  assert.equal(answer.department, null, 'a tie is not a confident pick');
  assert.match(answer.note, /tie/i, answer.note);
  assert.match(answer.note, /Sales/, answer.note);
  assert.match(answer.note, /Legal/, answer.note);
});

test('3c: a bookkeeping request routes to Billing / Finance on the P-06 keywords', async () => {
  const billing = DEFAULT_DEPARTMENTS.find((dept) => dept.id === 'billing-finance');
  assert.ok(billing, 'the Billing / Finance department still ships');
  for (const keyword of ['bookkeep', 'reconcil', 'bank statement', 'payroll']) {
    assert.ok(
      billing!.keywords.some((kw) => kw.startsWith(keyword)),
      `Billing / Finance still carries a "${keyword}" keyword`,
    );
  }

  // Before P-06 this text scored zero hits and fell to General Task.
  const answer = await pick('Handle the bookkeeping, reconcile the bank statement, and run payroll');
  assert.equal(answer.method, 'keyword', answer.note);
  assert.equal(answer.department?.id, 'billing-finance', answer.note);
});

test('3d: marketing-growth / finance-legal / creative-media resolve a non-empty SOP pool', async () => {
  const resolveTaskDepartmentName = (tasksModule as Record<string, unknown>).resolveTaskDepartmentName as
    | ((raw: string, companyId: string | null, policy: 'clear') => {
        department: string | null;
        clearedDepartment: string | null;
        valid: string[];
      })
    | undefined;
  assert.equal(
    typeof resolveTaskDepartmentName,
    'function',
    'P-02 exports the one department-name rule from src/lib/tasks.ts',
  );

  for (const [department, request] of [
    ['marketing-growth', 'Marketing email campaign for the newsletter'],
    ['finance-legal', 'Bookkeeping: reconcile the bank statement and run payroll'],
    ['creative-media', 'Design a new thumbnail and a logo for the launch'],
  ] as const) {
    // No company row: nothing to look up, so the ten-department rule decides.
    const resolved = resolveTaskDepartmentName!(department, null, 'clear');
    assert.equal(resolved.clearedDepartment, department, `${department} is cleared off the task`);
    assert.ok(resolved.valid.length > 1, `${department} names more than one team`);

    // P-02 limits the router to that department's teams.
    const teams = new Set(resolved.valid);
    const limited = DEFAULT_DEPARTMENTS.filter((dept) => teams.has(dept.id));
    assert.equal(limited.length, resolved.valid.length, `${department}: every team is a real department`);

    const answer = await pick(request, limited);
    assert.ok(answer.department, `${department}: a team is picked (${answer.note})`);
    assert.ok(teams.has(answer.department!.id), `${department}: the pick ${answer.department!.id} is one of its teams`);

    // 3d's defect was 0 procedures for the department name. The real pool the
    // dispatcher scores now resolves through the picked team.
    const pool = resolveEligibleSops(STARTER_POOL, {
      title: request,
      department: answer.department!.id,
    });
    assert.ok(
      pool.eligible.length > 0,
      `${department} resolves procedures through ${answer.department!.id} (got ${pool.eligible.length})`,
    );
  }
});

test('3c/3d: a candle-wholesale custom team is custom in both registries and keeps its own procedures', async () => {
  // F-22 — ONE resolver: the group map says null, the screen map says custom,
  // and those are the same answer.
  assert.equal(departmentGroupOf('candle-wholesale'), null);
  assert.equal(departmentOf('candle-wholesale'), 'custom');
  assert.equal(departmentGroupOf('candle-wholesale') ?? 'custom', departmentOf('candle-wholesale'));

  const pool = resolveEligibleSops(
    [
      ...STARTER_POOL,
      {
        id: 'candle-1',
        name: 'Wholesale candle order',
        slug: 'wholesale-candle-order',
        description: null,
        version: 1,
        department: 'candle-wholesale',
        steps: '[]',
        created_at: '',
        updated_at: '',
      },
    ],
    { title: 'Fill the wholesale candle order', department: 'candle-wholesale' },
  );
  assert.deepEqual(pool.eligible.map((sop) => sop.id), ['candle-1'], 'its own procedure, never a shipped department’s');
  assert.equal(pool.widened, false, 'a custom team never rides a sibling fallback');
});

test('3c: "Handle this for me please" stays General Task (catch-all unchanged)', async () => {
  const answer = await pick('Handle this for me please');
  assert.equal(answer.department, null);
  assert.equal(answer.method, 'general');
});
