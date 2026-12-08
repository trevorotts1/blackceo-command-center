/**
 * R9-BOARDS (WF-09) — both ten-department screens read the ONE WF-09 routing
 * helper (`groupedDepartments`), and every department group carries its
 * standard specialties inside it (the specialty roll-up).
 *
 * Master document section 2: ten departments, 30 standard specialties, each
 * specialty homed under exactly one department. The helper is the single
 * listing source; these tests pin the two screens to it so the listing cannot
 * drift screen by screen.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { groupedDepartments } from '../../src/lib/routing/department-groups';
import { rollUpDepartments, standardSpecialties } from '../../src/app/ceo-board/departments/_lib';
import { groupWorkspacesByDepartment } from '../../src/app/tasks/by-department/_lib';

test('[R9-BOARDS] CEO board roll-up reads the routing helper listing verbatim', () => {
  const helper = groupedDepartments();
  const { departments } = rollUpDepartments([]);
  assert.deepEqual(
    departments.map((d) => ({ id: d.id, label: d.label, specialties: d.specialties })),
    helper,
  );
  assert.equal(standardSpecialties().length, 29); // DEC6 CORE-03: General Task, the 30th, sits in `general`
});

test('[R9-BOARDS] by-department groups carry the helper specialties (roll-up)', () => {
  const helperById = new Map(groupedDepartments().map((d) => [d.id, d]));
  const groups = groupWorkspacesByDepartment(
    standardSpecialties().map((slug) => ({
      id: `id-${slug}`,
      slug,
      name: slug,
      description: '',
    })),
  );
  assert.equal(groups.length, 10);
  for (const group of groups) {
    const helper = helperById.get(group.id);
    assert.ok(helper, `${group.id} is a real department`);
    assert.deepEqual(group.specialties, helper.specialties, `${group.id} specialties`);
    assert.ok(group.specialties.length > 0, `${group.id} lists its specialties`);
  }
});
