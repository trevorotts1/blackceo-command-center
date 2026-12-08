/**
 * wfc CC-03 — the canonical-departments route carries `groups` (the ten
 * departments, each expanding to its specialties) next to the existing live
 * list, and every existing key passes through unchanged.
 *
 * Pure composition test: no DB, no network, no script execution.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';

import { departmentGroups, withGroups } from '../../src/app/api/interview/canonical-departments/route';
import type { CanonicalDepartments } from '../../src/lib/interview/seam';

const ORDER = [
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

const sample: CanonicalDepartments = {
  source: 'naming-map',
  naming_map_version: 'v-fixture',
  mandatory_count: 2,
  mandatory: [
    { id: 'general-task', display_name: 'General Task', one_liner: 'Catch-all work' },
    { id: 'research', display_name: 'Research', one_liner: 'Look things up' },
  ],
  universal_primary_count: 0,
  universal_primary_vertical: [],
  floor: 30,
};

test('groups lists the ten departments in master-document order', () => {
  const { groups } = withGroups(sample);
  assert.equal(groups.length, 10);
  assert.deepEqual(groups.map((g) => g.id), ORDER);
  for (const g of groups) {
    assert.ok(g.label.length > 0, g.id);
    assert.ok(g.specialties.length > 0, g.id);
  }
});

test('each group expands to that department\'s specialties, unchanged identifiers', () => {
  const { groups } = withGroups(sample);
  const byId = new Map(groups.map((g) => [g.id, g]));
  assert.deepEqual(byId.get('leadership-planning')!.specialties, [
    'research',
    'project-architecture-office',
    'master-orchestrator',
  ]);
  assert.deepEqual(byId.get('marketing-growth')!.specialties, [
    'marketing',
    'communications',
    'social-media',
    'paid-advertisement',
  ]);
  assert.deepEqual(byId.get('finance-legal')!.specialties, ['billing-finance', 'legal']);
  assert.deepEqual(byId.get('personal-assistance')!.specialties, ['personal-assistant']);
  const floor = groups.flatMap((g) => g.specialties);
  assert.equal(floor.length, 29, 'twenty-nine standard specialties across the ten groups (the thirtieth, General Task, sits in `general`)');
});

test('existing keys pass through unchanged and groups is added beside them', () => {
  const result = withGroups(sample);
  for (const [key, value] of Object.entries(sample)) {
    assert.deepEqual((result as unknown as Record<string, unknown>)[key], value, key);
  }
  assert.deepEqual(Object.keys(result).sort(), [...Object.keys(sample), 'groups'].sort());
});

test('withGroups does not mutate the input list', () => {
  const snapshot = JSON.parse(JSON.stringify(sample));
  withGroups(sample);
  assert.deepEqual(sample, snapshot);
  assert.equal((sample as unknown as Record<string, unknown>).groups, undefined);
});

test('departmentGroups is stable across calls', () => {
  assert.deepEqual(departmentGroups(), departmentGroups());
});
