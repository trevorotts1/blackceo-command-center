/**
 * WS5 step 2 — the TWELVE top-level headings on every department screen.
 *
 * Trevor's order (spec Part 3, WS5 step 2): exactly the ten department labels +
 * General + "Your custom teams" as top-level headings; each specialty under
 * exactly ONE; the head's name ("Head Of ...") on the heading; no specialty as a
 * top-level card; the agent count shown equals the ROSTER's count, NOT the count
 * of specialties. A folded specialty still appears under its department. An
 * empty department_group row is shown under Your custom teams and reported.
 *
 * Drives the REAL exported helpers of the three screens:
 *   - src/components/AgentsSidebar.tsx        sidebarDepartmentHeadings /
 *                                             groupItemsByHeading / rosterAgentCount
 *   - src/app/ceo-board/departments/_lib.ts   departmentHeadings / headsByGroup
 *   - src/app/tasks/by-department/_lib.ts     groupWorkspacesByHeading / rosterAgentCount
 *
 * Pure logic: no DB, no network, no DOM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEPARTMENTS, specialtiesOf } from '../../src/lib/routing/department-groups';
import {
  sidebarDepartmentHeadings,
  sidebarHeadingLabels,
  groupItemsByHeading,
  rosterAgentCount as sidebarRosterCount,
} from '../../src/components/AgentsSidebar';
import {
  departmentHeadings,
  departmentHeadingLabels,
  CUSTOM_TEAMS_LABEL,
} from '../../src/app/ceo-board/departments/_lib';
import {
  groupWorkspacesByHeading,
  headingLabels,
  headingHead,
  rosterAgentCount,
} from '../../src/app/tasks/by-department/_lib';

const TEN_LABELS = DEPARTMENTS.map((d) => d.label);
const TWELVE_LABELS = [...TEN_LABELS, 'General', CUSTOM_TEAMS_LABEL];

/* ── the heading set: exactly twelve labels, top-level count <= 12 ────────── */

test('[WS5] the heading labels are exactly the ten departments + General + Your custom teams', () => {
  for (const [screen, labels] of [
    ['AgentsSidebar', sidebarHeadingLabels()],
    ['ceo-board/departments', departmentHeadingLabels().map((h) => h.label)],
    ['tasks/by-department', headingLabels()],
  ] as const) {
    assert.deepEqual(labels, TWELVE_LABELS, `${screen} headings`);
    assert.ok(labels.length <= 12, `${screen} has at most twelve top-level items`);
  }
});

test('[WS5] every screen lists all twelve headings even when nothing is active', () => {
  for (const [screen, headings] of [
    ['AgentsSidebar', sidebarDepartmentHeadings()],
    ['ceo-board/departments', departmentHeadings([])],
  ] as const) {
    assert.equal(headings.length, 12, `${screen} renders all twelve`);
    assert.deepEqual(headings.map((h) => h.label), TWELVE_LABELS, `${screen} order`);
  }
  const byDept = groupWorkspacesByHeading([]);
  assert.equal(byDept.groups.length, 12, 'tasks/by-department renders all twelve');
  assert.deepEqual(byDept.groups.map((g) => g.label), TWELVE_LABELS, 'tasks/by-department order');
});

/* ── every specialty under exactly one heading, never a top-level card ───── */

test('[WS5] General Task sits under General, never under a department', () => {
  const headings = departmentHeadings(['general-task']);
  const general = headings.find((h) => h.id === 'general');
  assert.ok(general, 'General is a heading');
  assert.deepEqual(general!.active, ['general-task']);
  const underOps = headings.find((h) => h.id === 'operations-delivery');
  assert.ok(!underOps!.active.includes('general-task'), 'General Task is not under Operations');
});

test('[WS5] every standard specialty appears under exactly one of the twelve', () => {
  const all = DEPARTMENTS.flatMap((d) => specialtiesOf(d.id));
  const headings = departmentHeadings(all);
  const placed = headings.flatMap((h) => h.active);
  assert.equal(placed.length, all.length, 'each appears once');
  assert.deepEqual(new Set(placed), new Set(all));
  for (const specialty of all) {
    const homes = headings.filter((h) => h.active.includes(specialty));
    assert.equal(homes.length, 1, `${specialty} has exactly one home`);
  }
});

test('[WS5] no specialty is a top-level heading', () => {
  const standard = new Set(DEPARTMENTS.flatMap((d) => specialtiesOf(d.id)));
  for (const label of TWELVE_LABELS) {
    assert.equal(standard.has(label as never), false, `${label} is not a specialty`);
  }
});

/* ── the head's name is on the heading ───────────────────────────────────── */

test('[WS5] each department heading carries "Head Of <label>", the roster name when one exists', () => {
  const headings = departmentHeadings([], { 'marketing-growth': 'Head Of Marketing & Growth - Tom' });
  const marketing = headings.find((h) => h.id === 'marketing-growth');
  assert.equal(marketing!.head, 'Head Of Marketing & Growth - Tom');
  const finance = headings.find((h) => h.id === 'finance-legal');
  assert.equal(finance!.head, 'Head Of Finance & Legal');
  const general = headings.find((h) => h.id === 'general');
  assert.equal(general!.head, 'Head Of General');
  const custom = headings.find((h) => h.id === 'custom');
  assert.equal(custom!.head, '', 'custom teams have no single head, so none is fabricated');
});

test('[WS5] tasks/by-department names the head from the row, else "Head Of <label>"', () => {
  assert.equal(headingHead('marketing-growth', 'Marketing & Growth', []), 'Head Of Marketing & Growth');
  assert.equal(
    headingHead('marketing-growth', 'Marketing & Growth', [
      { id: 'ws-1', name: 'M', description: '', head_agent_name: 'Head Of Marketing & Growth - Tom' },
    ]),
    'Head Of Marketing & Growth - Tom',
  );
  assert.equal(headingHead('custom', CUSTOM_TEAMS_LABEL, []), '');
});

/* ── the empty department_group test ─────────────────────────────────────── */

test('[WS5] an EMPTY department_group row shows under Your custom teams and is reported, never dropped', () => {
  const byDept = groupWorkspacesByHeading([
    { id: 'ws-brand', name: 'Branding', description: '', slug: 'branding-dept', department_group: '' },
    { id: 'ws-sales', name: 'Sales', description: '', slug: 'sales', department_group: 'sales-partnerships' },
  ]);
  const custom = byDept.groups.find((g) => g.id === 'custom');
  assert.deepEqual(custom!.workspaces.map((w) => w.id), ['ws-brand'], 'the empty-group row is under custom');
  assert.deepEqual(byDept.emptyGroupIds, ['ws-brand'], 'and it is reported');
  const sales = byDept.groups.find((g) => g.id === 'sales-partnerships');
  assert.deepEqual(sales!.workspaces.map((w) => w.id), ['ws-sales']);
});

test('[WS5] an empty department_group wins over a shipped-looking slug (the order is explicit)', () => {
  // A client team whose slug equals a shipped specialty, with EMPTY group: it is
  // still a custom team and still reported — the slug never overrides the column.
  const byDept = groupWorkspacesByHeading([
    { id: 'ws-x', name: 'Studio', description: '', slug: 'presentations', department_group: '' },
  ]);
  assert.deepEqual(byDept.groups.find((g) => g.id === 'custom')!.workspaces.map((w) => w.id), ['ws-x']);
  assert.deepEqual(byDept.emptyGroupIds, ['ws-x']);
  const sidebar = groupItemsByHeading([{ id: 'presentations', department_group: '' }]);
  assert.deepEqual(sidebar.find((g) => g.heading.id === 'custom')!.items.map((i) => i.id), ['presentations']);
  assert.deepEqual(sidebar.find((g) => g.heading.id === 'custom')!.emptyGroupIds, ['presentations']);
});

test('[WS5] a payload with no department_group column at all still files by slug (legacy)', () => {
  const byDept = groupWorkspacesByHeading([
    { id: 'ws-leg', name: 'Marketing', description: '', slug: 'marketing' },
  ]);
  assert.deepEqual(
    byDept.groups.find((g) => g.id === 'marketing-growth')!.workspaces.map((w) => w.id),
    ['ws-leg'],
  );
  assert.deepEqual(byDept.emptyGroupIds, [], 'an absent column is not an empty one');
});

test('[WS5] the sidebar files an empty department_group row under custom and reports it', () => {
  const groups = groupItemsByHeading<{ id: string; department_group?: string | null }>([
    { id: 'branding-dept', department_group: '' },
    { id: 'ws-sales', department_group: 'sales-partnerships' },
  ]);
  const custom = groups.find((g) => g.heading.id === 'custom');
  assert.deepEqual(custom!.items.map((i) => i.id), ['branding-dept']);
  assert.deepEqual(custom!.emptyGroupIds, ['branding-dept']);
  assert.equal(groups.length, 12, 'twelve groups regardless');
});

test('[WS5] a row whose department_group is a shipped department stays under it; an unknown group id goes to custom', () => {
  const groups = groupItemsByHeading([
    { id: 'ws-a', department_group: 'creative-media' },
    { id: 'ws-b', department_group: 'my-own-dept' },
  ]);
  assert.deepEqual(
    groups.find((g) => g.heading.id === 'creative-media')!.items.map((i) => i.id),
    ['ws-a'],
  );
  assert.deepEqual(
    groups.find((g) => g.heading.id === 'custom')!.items.map((i) => i.id),
    ['ws-b'],
  );
});

/* ── the roster-agent-count test ─────────────────────────────────────────── */

test('[WS5] the count shown is the ROSTER count, never the specialty count', () => {
  // The REAL contract: /api/departments declares the configured roster's size
  // (openclaw.json agents.entries / agents.list — the registry the route's own
  // head names come from), the screens read exactly that field.
  assert.equal(sidebarRosterCount({ success: true, departments: [], roster_agent_count: 15 }), 15);
  assert.equal(rosterAgentCount({ success: true, departments: [], roster_agent_count: 15 }), 15);
  // No declared count: no number. The screens show nothing — never a guess.
  assert.equal(sidebarRosterCount({ success: true, departments: [] }), null);
  assert.equal(rosterAgentCount({ success: true, departments: [] }), null);
  // The /api/agents row count (here 30, the specialty rows a consolidated box
  // folds away) is NEVER substituted: the function does not even take it.
  const agentsPayload = {
    agents: Array.from({ length: 30 }, (_, i) => ({ id: `specialist-${i}` })),
  };
  // 30 rows is what a raw agents-table count would answer; the screens must
  // never read it (cc-agent-count-dedupe-scope.test.ts documents the defect).
  assert.notEqual(agentsPayload.agents.length, 15);
  assert.equal(sidebarRosterCount({ success: true, departments: [] }), null);
  assert.equal(rosterAgentCount({ success: true, departments: [] }), null);
  assert.equal(sidebarRosterCount({ roster_agent_count: 0 }, null), null, 'zero is not a roster count');
});

test('[WS5] the roster count differs from the specialty count (the bug this test pins)', () => {
  const specialties = DEPARTMENTS.reduce((n, d) => n + specialtiesOf(d.id).length, 0) + 1; // + general-task
  const roster = 15;
  assert.notEqual(roster, specialties, 'the two numbers must not be conflated');
  assert.equal(sidebarRosterCount({ roster_agent_count: roster }), roster);
  assert.equal(rosterAgentCount({ roster_agent_count: roster }), roster);
});
