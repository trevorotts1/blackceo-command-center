/**
 * FX-12 — every screen resolves a team's department through ONE function with
 * ONE fallback, so an older slug (`dept-marketing`, `ceo`, uppercase) lands in
 * the same place everywhere, and a client team whose slug happens to equal a
 * department id stays under "Your custom teams".
 *
 * Pure resolver test: no DB, no network, no DOM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { departmentOf } from '../../src/lib/routing/department-groups';
import { groupByDepartment } from '../../src/components/AgentsSidebar';
import { groupDepartmentsByHome } from '../../src/app/settings/intelligence/_lib';

test('[FX-12] an older `dept-` slug resolves where its bare form does', () => {
  assert.equal(departmentOf('dept-marketing'), departmentOf('marketing'));
  assert.equal(departmentOf('dept-marketing'), 'marketing-growth');
});

test('[FX-12] `ceo` resolves to master-orchestrator, not custom', () => {
  assert.equal(departmentOf('ceo'), departmentOf('master-orchestrator'));
  assert.notEqual(departmentOf('ceo'), 'custom');
  assert.equal(departmentOf('ceo'), 'leadership-planning');
});

test('[FX-12] an uppercase slug resolves where its lowercase form does', () => {
  assert.equal(departmentOf('DEPT-MARKETING'), departmentOf('marketing'));
});

test('[FX-12] a client-created identity is custom', () => {
  assert.equal(departmentOf('my-client-invented-team'), 'custom');
});

test('[FX-12] a client team named like a department stays custom', () => {
  assert.equal(departmentOf('customer-success'), 'custom');
});

test('[FX-12] the sidebar groups both spellings into one department', () => {
  const groups = groupByDepartment([{ id: 'dept-marketing' }, { id: 'marketing' }]);
  assert.equal(groups.length, 1, JSON.stringify(groups.map((g) => g.id)));
  assert.equal(groups[0].id, 'marketing-growth');
  assert.equal(groups[0].items.length, 2);
});

test('[FX-12] intelligence settings puts a `dept-` slug under its department', () => {
  const { groups, custom } = groupDepartmentsByHome([{ id: 'x', slug: 'dept-marketing' }]);
  assert.deepEqual(custom, []);
  const marketing = groups.find((g) => g.id === 'marketing-growth');
  assert.ok(marketing, 'marketing-growth section present');
  assert.equal(marketing.departments.length, 1);
});
