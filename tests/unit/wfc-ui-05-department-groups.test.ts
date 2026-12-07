/**
 * UI-05 — `AgentsSidebar` groups its entries by canonical home department
 * (CC-01 resolver: `departmentOf` / `DEPARTMENTS`). Client-created identities
 * collect under a final "Your custom teams" group; every entry appears once.
 *
 * Runs via the Node built-in test runner under tsx (`npm run test:unit`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { groupByDepartment } from '../../src/components/AgentsSidebar';

const entry = (id: string) => ({ id });

test('[UI-05] entries group under their canonical department in canonical order', () => {
  const groups = groupByDepartment([
    entry('podcast'),
    entry('sales'),
    entry('marketing'),
    entry('master-orchestrator'),
    entry('general-task'),
  ]);

  assert.deepEqual(
    groups.map((g) => g.id),
    [
      'leadership-planning',
      'marketing-growth',
      'sales-partnerships',
      'creative-media',
      'operations-delivery',
    ],
  );
  assert.deepEqual(
    groups.map((g) => g.items.map((i) => i.id)),
    [['master-orchestrator'], ['marketing'], ['sales'], ['podcast'], ['general-task']],
  );
  assert.equal(groups[0].label, 'Leadership & Planning');
});

test('[UI-05] only unknown identities collect under a final "Your custom teams" group', () => {
  const groups = groupByDepartment([
    entry('acme-internal'),
    entry('marketing'),
    entry('zeta-team'),
  ]);

  assert.deepEqual(groups.map((g) => g.id), ['marketing-growth', 'custom']);
  assert.equal(groups[1].label, 'Your custom teams');
  assert.deepEqual(groups[1].items.map((i) => i.id), ['acme-internal', 'zeta-team']);
});

test('[UI-05] every entry appears exactly once; empty input yields no groups', () => {
  const items = [entry('sales'), entry('video'), entry('unknown-x'), entry('billing')];
  const flat = groupByDepartment(items).flatMap((g) => g.items.map((i) => i.id));

  assert.equal(flat.length, items.length);
  assert.deepEqual([...flat].sort(), items.map((i) => i.id).sort());
  assert.deepEqual(groupByDepartment([]), []);
});
