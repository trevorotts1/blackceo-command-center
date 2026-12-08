/**
 * SF-3: every team-slug grouping screen resolves slugs the same way.
 *
 * canonicalDeptSlug maps live variants (dept-marketing, dept-ceo, alias names)
 * to the canonical bare slug. Before this row only tasks/by-department and
 * MissionQueue did; the agents sidebar, settings/intelligence, ceo-board
 * departments and /api/departments did not, so one team could appear under
 * "Your custom teams" on some screens and under its department on others.
 *
 * Run: node --import tsx --test tests/unit/wfc-sf3-slug-normalization.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { groupDepartmentsByHome } from '@/app/settings/intelligence/_lib';
import { rollUpDepartments } from '@/app/ceo-board/departments/_lib';
import { groupByDepartment } from '@/components/AgentsSidebar';

test('settings/intelligence groups a dept-prefixed slug under its department', () => {
  const { groups, custom } = groupDepartmentsByHome([
    { id: 'ws1', slug: 'dept-marketing' },
    { id: 'ws2', slug: 'dept-ceo' },
  ]);
  assert.equal(custom.length, 0);
  const marketing = groups.find((g) => g.id === 'marketing-growth');
  const leadership = groups.find((g) => g.id === 'leadership-planning');
  assert.deepEqual(marketing?.departments.map((d) => d.id), ['ws1']);
  assert.deepEqual(leadership?.departments.map((d) => d.id), ['ws2']);
});

test('ceo-board departments rolls variants up once, under the canonical home', () => {
  const result = rollUpDepartments(['dept-marketing', 'marketing', 'dept-ceo', 'ceo']);
  const marketing = result.departments.find((d) => d.id === 'marketing-growth');
  const leadership = result.departments.find((d) => d.id === 'leadership-planning');
  assert.deepEqual(marketing?.active, ['marketing']);
  assert.deepEqual(leadership?.active, ['master-orchestrator']);
  assert.deepEqual(result.custom, []);
});

test('agents sidebar groups dept-prefixed ids like the other screens', () => {
  const groups = groupByDepartment([
    { id: 'dept-marketing' },
    { id: 'dept-ceo' },
    { id: 'acme-client-team' },
  ]);
  const marketing = groups.find((g) => g.id === 'marketing-growth');
  const leadership = groups.find((g) => g.id === 'leadership-planning');
  const custom = groups.find((g) => g.id === 'custom');
  assert.deepEqual(marketing?.items.map((i) => i.id), ['dept-marketing']);
  assert.deepEqual(leadership?.items.map((i) => i.id), ['dept-ceo']);
  assert.deepEqual(custom?.items.map((i) => i.id), ['acme-client-team']);
});

test('a genuinely client-created slug still lands in custom', () => {
  const { custom } = groupDepartmentsByHome([{ id: 'ws9', slug: 'my-side-hustle' }]);
  assert.deepEqual(custom.map((d) => d.id), ['ws9']);
});
