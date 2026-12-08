/**
 * Direct unit test for screenDepartmentOf (src/lib/routing/department-groups.ts):
 * General Task shows under Operations & Delivery on the ten-department screens,
 * while departmentOf (interview board, migration) still reports `general`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { departmentOf, screenDepartmentOf } from '../../src/lib/routing/department-groups';

test('General Task files under operations-delivery on screens but general elsewhere', () => {
  assert.equal(departmentOf('general-task'), 'general');
  assert.equal(screenDepartmentOf('general-task'), 'operations-delivery');
  assert.equal(screenDepartmentOf('dept-general-task'), 'operations-delivery');
});

test('every other identity resolves identically to departmentOf', () => {
  for (const id of ['marketing', 'billing', 'legal-compliance', 'dept-marketing', 'no-such-identity-xyz']) {
    assert.equal(screenDepartmentOf(id), departmentOf(id), id);
  }
  assert.equal(screenDepartmentOf('no-such-identity-xyz'), 'custom');
});
