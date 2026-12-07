/**
 * wfc CC-01 — the vendored department group map resolves every shipped
 * identity to exactly one of the ten departments, both verified aliases
 * resolve before lookup, and an unknown (client-created) identity is `custom`.
 *
 * Pure resolver test: no DB, no network, no fixtures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { departmentOf, specialtiesOf, DEPARTMENTS } from '../../src/lib/routing/department-groups';

test('departmentOf resolves one identity per department (10 cases)', () => {
  const cases: [string, string][] = [
    ['research', 'leadership-planning'],
    ['social-media', 'marketing-growth'],
    ['sales', 'sales-partnerships'],
    ['graphics', 'creative-media'],
    ['funnels', 'technology-automation'],
    ['customer-support', 'customer-success'],
    ['scheduling-dispatch', 'operations-delivery'],
    ['billing-finance', 'finance-legal'],
    ['healer', 'quality-reliability'],
    ['personal-assistant', 'personal-assistance'],
  ];
  for (const [identity, expected] of cases) {
    assert.equal(departmentOf(identity), expected, identity);
  }
});

test('departmentOf falls back to custom for an unknown identity', () => {
  assert.equal(departmentOf('my-client-invented-team'), 'custom');
});

test('departmentOf resolves the two aliases before lookup', () => {
  assert.equal(departmentOf('billing'), 'finance-legal');
  assert.equal(departmentOf('legal-compliance'), 'finance-legal');
});

test('departmentOf matches industry and compatibility identities like the Onboarding loader', () => {
  assert.equal(departmentOf('local-market-intelligence'), 'leadership-planning');
  assert.equal(departmentOf('creative'), 'creative-media');
});

test('DEPARTMENTS is the ordered ten with labels', () => {
  assert.equal(DEPARTMENTS.length, 10);
  assert.deepEqual(
    DEPARTMENTS.map((d) => d.id),
    [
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
    ],
  );
  for (const dept of DEPARTMENTS) {
    assert.equal(typeof dept.label, 'string');
    assert.ok(dept.label.length > 0, dept.id);
  }
});

test('specialtiesOf returns the department specialties and an empty list when unknown', () => {
  assert.deepEqual(specialtiesOf('creative-media'), [
    'graphics',
    'video',
    'audio',
    'presentations',
    'podcast',
  ]);
  assert.deepEqual(specialtiesOf('personal-assistance'), ['personal-assistant']);
  assert.deepEqual(specialtiesOf('not-a-department'), []);

  const total = DEPARTMENTS.reduce((n, d) => n + specialtiesOf(d.id).length, 0);
  assert.equal(total, 29, 'standard specialty floor across the ten (30 with General Task in `general`)');
  assert.deepEqual(specialtiesOf('general'), ['general-task']); // DEC6 CORE-03: General Task now homes in the eleventh department `general`, so the ten cards hold 29 specialties

  const copy = specialtiesOf('creative-media');
  copy.push('injected');
  assert.deepEqual(specialtiesOf('creative-media'), [
    'graphics',
    'video',
    'audio',
    'presentations',
    'podcast',
  ]);
});
