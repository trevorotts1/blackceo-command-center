/**
 * wfc UI-09 — Intelligence Settings lists each specialty's settings under its
 * home department, and no setting moves: every specialty appears exactly once
 * across the grouped sections, and an unknown (client-created) specialty lands
 * under "Your custom teams".
 *
 * Pure grouping logic from the page module: no DB, no network, no DOM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { groupDepartmentsByHome } from '../../src/app/settings/intelligence/page';

const specialties = [
  { id: 'uuid-graphics', slug: 'graphics', name: 'Graphics' },
  { id: 'uuid-sales', slug: 'sales', name: 'Sales' },
  { id: 'uuid-research', slug: 'research', name: 'Research' },
  { id: 'uuid-podcast', slug: 'podcast', name: 'Podcast' },
  { id: 'uuid-video', slug: 'video', name: 'Video' },
  { id: 'uuid-custom', slug: 'my-client-invented-team', name: 'My team' },
];

test('groups each specialty under its home department', () => {
  const { groups, custom } = groupDepartmentsByHome(specialties);

  const byId = new Map(groups.map((g) => [g.id, g.departments.map((d) => d.slug)]));
  assert.deepEqual(byId.get('leadership-planning'), ['research']);
  assert.deepEqual(byId.get('sales-partnerships'), ['sales']);
  assert.deepEqual(byId.get('creative-media'), ['graphics', 'podcast', 'video']);

  assert.deepEqual(custom.map((d) => d.slug), ['my-client-invented-team']);
});

test('no setting moves: every specialty appears exactly once', () => {
  const { groups, custom } = groupDepartmentsByHome(specialties);
  const seen = [...groups.flatMap((g) => g.departments), ...custom].map((d) => d.id);
  assert.equal(seen.length, specialties.length);
  assert.deepEqual(new Set(seen), new Set(specialties.map((d) => d.id)));
});

test('sections follow the ten-department order and skip empty ones', () => {
  const { groups } = groupDepartmentsByHome(specialties);
  const order = groups.map((g) => g.id);
  const canonical = [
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
  assert.deepEqual(order, canonical.filter((id) => order.includes(id)));
  assert.ok(order.every((id) => canonical.includes(id)));
});

test('falls back to id when a specialty has no slug', () => {
  const { groups } = groupDepartmentsByHome([{ id: 'healer' }]);
  const healerGroup = groups.find((g) => g.id === 'quality-reliability');
  assert.ok(healerGroup, 'healer belongs to quality-reliability');
  assert.deepEqual(healerGroup.departments.map((d) => d.id), ['healer']);
});
