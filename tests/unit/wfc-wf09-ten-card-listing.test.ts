/**
 * WF-09 — every named Command Center screen lists the ten departments with
 * their specialties inside.
 *
 * Asserts the REAL exported listing helpers of the named screens:
 *   - src/app/ceo-board/departments/_lib.ts   rollUpDepartments / standardSpecialties
 *   - src/components/AgentsSidebar.tsx        groupByDepartment
 *   - src/app/tasks/by-department/_lib.ts     groupWorkspacesByDepartment
 *
 * Grouping is display only: a client team whose slug happens to equal a
 * department id stays in "Your custom teams" (FX-12), so this file asserts the
 * ten cards and the specialty-inside roll-up, not identity re-homing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEPARTMENTS, departmentOf, specialtiesOf } from '../../src/lib/routing/department-groups';
import { rollUpDepartments, standardSpecialties } from '../../src/app/ceo-board/departments/_lib';
import { groupByDepartment } from '../../src/components/AgentsSidebar';
import { groupWorkspacesByDepartment } from '../../src/app/tasks/by-department/_lib';

const TEN_IDS = [
  'leadership-planning',
  'marketing-growth',
  'sales-partnerships',
  'creative-media',
  'technology-automation',
  'customer-success',
  'operations-delivery',
  'finance-legal',
  'quality-reliability',
  'personal-assistance',
];

test('[WF-09] the CEO board rolls up ten cards, each carrying its specialties', () => {
  const result = rollUpDepartments([]);
  assert.deepEqual(result.departments.map((d) => d.id), TEN_IDS);
  for (const card of result.departments) {
    assert.deepEqual(card.specialties, specialtiesOf(card.id), `${card.id} specialties`);
    assert.ok(card.specialties.length > 0, `${card.id} lists specialties inside the card`);
  }
});

test('[WF-09] every standard specialty sits under exactly one of the ten on every screen', () => {
  const standard = standardSpecialties();
  assert.equal(standard.length, 29); // DEC6 CORE-03: General Task, the 30th, sits in `general`

  const rollUp = rollUpDepartments(standard);
  assert.equal(rollUp.custom.length, 0);
  const rolled = rollUp.departments.flatMap((card) => card.active);
  assert.deepEqual(new Set(rolled), new Set(standard));

  const sidebar = groupByDepartment(standard.map((id) => ({ id })));
  assert.equal(sidebar.flatMap((g) => g.items).length, standard.length);
  assert.equal(sidebar.some((g) => g.id === 'custom'), false);

  const byDepartment = groupWorkspacesByDepartment(
    standard.map((slug) => ({ id: `id-${slug}`, slug, name: slug, description: '' })),
  );
  assert.equal(byDepartment.flatMap((g) => g.workspaces).length, standard.length);
  assert.equal(byDepartment.some((g) => g.id === 'custom'), false);

  for (const specialty of standard) {
    const home = departmentOf(specialty);
    assert.ok(TEN_IDS.includes(home), `${specialty} homes to a department (got ${home})`);
  }
});

test('[WF-09] a client-created identity is still custom on every screen', () => {
  assert.equal(departmentOf('my-client-invented-team'), 'custom');
  assert.deepEqual(rollUpDepartments(['my-client-invented-team']).custom, ['my-client-invented-team']);
  assert.deepEqual(
    groupByDepartment([{ id: 'my-client-invented-team' }]).map((g) => g.id),
    ['custom'],
  );
  assert.deepEqual(
    groupWorkspacesByDepartment([
      { id: 'x', slug: 'my-client-invented-team', name: 'Mine', description: '' },
    ]).map((g) => g.id),
    ['custom'],
  );
  // FX-12: a client team whose slug equals a department id is custom too.
  assert.equal(departmentOf('customer-success'), 'custom');
});
