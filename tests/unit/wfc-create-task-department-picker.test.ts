/**
 * WFC F-18 (BLOCKER I-01 / I-17) — the Department picker is built from the
 * box's REAL workspaces, grouped under the ten departments, with client-created
 * identities in their own group, and the "(whole department)" option is gone.
 *
 * The picker helper (`workspaceDepartmentPicker`) is what TaskModal renders;
 * this test pins it against the real workspace rows the API returns.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { workspaceDepartmentPicker } from '../../src/components/TaskModal';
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

test('[F-18] picker groups real workspaces under the ten departments, custom teams separate', () => {
  const groups = workspaceDepartmentPicker([
    { id: 'marketing', slug: 'marketing', name: 'Marketing' },
    { id: 'ws-uuid-1', slug: 'video', name: 'Video' },
    { id: 'ws-uuid-2', slug: 'sales', name: 'Sales' },
    { id: 'marketing-ops-team', slug: 'marketing-ops-team', name: 'Marketing Ops (custom)' },
  ]);

  // Every group is a real department (or the trailing custom group), in
  // master-document order, and carries only options this box actually has.
  const departmentGroupIds = groups.filter((g) => g.id !== 'custom').map((g) => g.id);
  for (const id of departmentGroupIds) {
    assert.ok(TEN_IDS.includes(id), `${id} is one of the ten departments`);
  }
  assert.deepEqual(
    departmentGroupIds,
    TEN_IDS.filter((id) => departmentGroupIds.includes(id)),
    'groups follow master-document order',
  );

  // The canonical slugs land in their home departments.
  const byId = new Map(groups.map((g) => [g.id, g]));
  assert.deepEqual(byId.get('marketing-growth')?.options.map((o) => o.value), ['marketing']);
  assert.deepEqual(byId.get('creative-media')?.options.map((o) => o.value), ['video']);
  assert.deepEqual(byId.get('sales-partnerships')?.options.map((o) => o.value), ['sales']);

  // Client-created identities collect under one final custom group.
  const custom = byId.get('custom');
  assert.ok(custom, 'custom teams get their own group');
  assert.deepEqual(custom!.options.map((o) => o.value), ['marketing-ops-team']);
  assert.equal(groups[groups.length - 1].id, 'custom', 'custom group is last');
});

test('[F-18] picker option values are specialties, never a bare department id', () => {
  const groups = workspaceDepartmentPicker(
    DEPARTMENTS.map((d) => ({ id: d.id, slug: d.id, name: d.label })),
  );
  const values = groups.flatMap((g) => g.options.map((o) => o.value));
  for (const value of values) {
    assert.equal(TEN_IDS.includes(value), false, `"${value}" must not be offered as a selectable department id`);
  }
  // A single-specialty department workspace offers exactly its specialty.
  const salesGroup = groups.find((g) => g.id === 'sales-partnerships');
  assert.deepEqual(salesGroup?.options.map((o) => o.value), ['sales']);
  // A multi-specialty department workspace offers its real specialties, never
  // the whole-department value.
  const marketingGroup = groups.find((g) => g.id === 'marketing-growth');
  assert.deepEqual(
    marketingGroup?.options.map((o) => o.value),
    ['marketing', 'communications', 'social-media', 'paid-advertisement'],
  );
});

test('[F-18] picker never renders a "(whole department)" option', () => {
  const groups = workspaceDepartmentPicker([
    { id: 'marketing', slug: 'marketing', name: 'Marketing' },
    { id: 'video', slug: 'video', name: 'Video' },
  ]);
  for (const group of groups) {
    for (const option of group.options) {
      assert.equal(
        /whole department/i.test(option.label),
        false,
        `option "${option.label}" must not be a whole-department choice`,
      );
    }
  }
});

test('[F-18] picker de-duplicates nothing it should not, and copies are isolated', () => {
  const source = [{ id: 'marketing', slug: 'marketing', name: 'Marketing' }];
  const first = workspaceDepartmentPicker(source);
  const second = workspaceDepartmentPicker(source);
  assert.deepEqual(first, second, 'same input → same picker');
  first[0].options.push({ value: 'injected', label: 'Injected' });
  assert.deepEqual(
    workspaceDepartmentPicker(source)[0].options.map((o) => o.value),
    ['marketing'],
    'mutating one picker cannot corrupt the next',
  );
});
