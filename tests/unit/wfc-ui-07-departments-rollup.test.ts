/**
 * wfc-ui-07 — the CEO board Departments screen is a TEN department view with
 * a specialty roll-up (release invariant 10: every active specialty is
 * reachable under exactly one of the ten department cards; custom departments
 * are shown).
 *
 * Drives the REAL exported logic from
 * src/app/ceo-board/departments/page.tsx — standardSpecialties() and
 * rollUpDepartments() — never a re-implementation.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Relative on purpose: under `node --test` the tsx loader resolves the `@/`
// alias in a way that loses node_modules for the page's own `next/navigation`
// import; the relative path keeps resolution anchored to this file.
import { rollUpDepartments, standardSpecialties } from '../../src/app/ceo-board/departments/_lib';
import { DEPARTMENTS } from '../../src/lib/routing/department-groups';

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

test('the view has exactly ten departments, in section 2 order', () => {
  assert.equal(DEPARTMENTS.length, 10);
  assert.deepEqual(
    DEPARTMENTS.map((d) => d.id),
    TEN_IDS,
  );
  for (const department of DEPARTMENTS) {
    assert.ok(department.label.length > 0, `${department.id} has a label`);
  }
});

test('the standard floor is 30 specialties, all unique', () => {
  const standard = standardSpecialties();
  // DEC6 CORE-03: 29 across the ten departments; General Task is the 30th, in `general`.
  assert.equal(standard.length, 29);
  assert.equal(new Set(standard).size, 29);
});

test('every active standard specialty rolls up under exactly one department', () => {
  const result = rollUpDepartments(standardSpecialties());

  assert.equal(result.departments.length, 10);
  assert.deepEqual(result.custom, []);

  const rolled = result.departments.flatMap((d) => d.active);
  assert.equal(rolled.length, 29, 'every specialty appears exactly once');
  assert.deepEqual(new Set(rolled), new Set(standardSpecialties()));
});

test('a department with nothing active still renders in the ten department view', () => {
  const result = rollUpDepartments(['sales']);
  assert.equal(result.departments.length, 10);

  const leadership = result.departments.find((d) => d.id === 'leadership-planning');
  assert.ok(leadership);
  assert.deepEqual(leadership.active, []);
  assert.equal(leadership.specialties.length, 3);

  const sales = result.departments.find((d) => d.id === 'sales-partnerships');
  assert.deepEqual(sales?.active, ['sales']);
});

test('an identity none of the ten owns is shown as a custom team', () => {
  const result = rollUpDepartments(['sales', 'my-own-team']);
  assert.deepEqual(result.custom, ['my-own-team']);
  const rolled = result.departments.flatMap((d) => d.active);
  assert.ok(!rolled.includes('my-own-team'));
});

test('the two verified aliases resolve before lookup', () => {
  const result = rollUpDepartments(['billing', 'legal-compliance']);
  const finance = result.departments.find((d) => d.id === 'finance-legal');
  assert.deepEqual(finance?.active, ['billing-finance', 'legal']);
  assert.deepEqual(result.custom, []);
});

test('blank, duplicate and padded identifiers collapse to one entry each', () => {
  const result = rollUpDepartments(['  marketing ', 'marketing', '', '   ', 'funnels', 'funnels']);
  const rolled = result.departments.flatMap((d) => d.active);
  assert.deepEqual(rolled, ['marketing', 'funnels']);
  assert.deepEqual(result.custom, []);
});
