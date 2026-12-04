/**
 * wfc UI-03 — ReviewScreen groups the saved team decisions by their home
 * department (the ten departments in order, then "Your custom teams") and never
 * changes a decision.
 *
 * Pure logic test over the screen's exported grouping helper: no DB, no network,
 * no render. Runs under the Node test runner via tsx.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CUSTOM_DEPARTMENTS_LABEL,
  groupDecisionsByDepartment,
} from '../../src/components/interview/ReviewScreen';

test('UI-03 groups kept specialties under their department, in department order', () => {
  const groups = groupDecisionsByDepartment(
    ['graphics', 'sales', 'research', 'customer-support'],
    [],
  );

  assert.deepEqual(
    groups.map((g) => g.id),
    ['leadership-planning', 'sales-partnerships', 'creative-media', 'customer-success'],
  );
  assert.deepEqual(groups[0].specialties.map((s) => s.id), ['research']);
  assert.equal(groups[0].specialties[0].kept, true);
  assert.equal(groups.every((g) => g.label.length > 0), true);
});

test('UI-03 keeps removed specialties grouped and marked not kept', () => {
  const groups = groupDecisionsByDepartment(['marketing'], ['video', 'healer']);

  assert.deepEqual(groups.map((g) => g.id), [
    'marketing-growth',
    'creative-media',
    'quality-reliability',
  ]);
  assert.deepEqual(groups.find((g) => g.id === 'marketing-growth')?.specialties, [
    { id: 'marketing', kept: true },
  ]);
  assert.deepEqual(groups.find((g) => g.id === 'creative-media')?.specialties, [
    { id: 'video', kept: false },
  ]);
  assert.deepEqual(groups.find((g) => g.id === 'quality-reliability')?.specialties, [
    { id: 'healer', kept: false },
  ]);
});

test('UI-03 resolves aliases before grouping (billing -> Finance & Legal)', () => {
  const groups = groupDecisionsByDepartment([], ['billing']);

  assert.deepEqual(groups.map((g) => g.id), ['finance-legal']);
  assert.deepEqual(groups[0].specialties, [{ id: 'billing', kept: false }]);
});

test('UI-03 puts client-created identities under "Your custom teams" last', () => {
  const groups = groupDecisionsByDepartment(['my-invented-team', 'sales'], []);

  assert.deepEqual(groups.map((g) => g.id), ['sales-partnerships', 'custom']);
  assert.equal(groups[1].label, CUSTOM_DEPARTMENTS_LABEL);
  assert.equal(groups[1].label, 'Your custom teams');
  assert.deepEqual(groups[1].specialties, [{ id: 'my-invented-team', kept: true }]);
});

test('UI-03 leaves the saved decisions untouched (inputs are not mutated)', () => {
  const covered = ['graphics', 'sales'];
  const declined = ['video'];
  const coveredSnapshot = [...covered];
  const declinedSnapshot = [...declined];

  groupDecisionsByDepartment(covered, declined);

  assert.deepEqual(covered, coveredSnapshot);
  assert.deepEqual(declined, declinedSnapshot);
});

test('UI-03 returns an empty list when nothing has been decided', () => {
  assert.deepEqual(groupDecisionsByDepartment([], []), []);
});
