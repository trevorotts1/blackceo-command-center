/**
 * wfc UI-04 — /tasks/by-department groups workspaces by their home
 * department with specialties beneath, and client-created workspaces under
 * "Your custom teams".
 *
 * Pure logic test over the page's exported grouping helper: no DB, no
 * network, no render. Runs under the Node test runner via tsx.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CUSTOM_TEAMS_LABEL,
  groupWorkspacesByDepartment,
  type Workspace,
} from '../../src/app/tasks/by-department/page';

function ws(slug: string, name = slug): Workspace {
  return { id: `id-${slug}`, slug, name, description: '' };
}

test('UI-04 groups specialties under their department', () => {
  const groups = groupWorkspacesByDepartment([
    ws('graphics'),
    ws('sales'),
    ws('research'),
    ws('customer-support'),
  ]);

  assert.deepEqual(
    groups.map((g) => g.id),
    ['leadership-planning', 'sales-partnerships', 'creative-media', 'customer-success'],
  );
  assert.deepEqual(groups[0].workspaces.map((w) => w.slug), ['research']);
  assert.deepEqual(groups[2].workspaces.map((w) => w.slug), ['graphics']);
  assert.equal(groups.every((g) => g.label.length > 0), true);
});

test('UI-04 keeps the ten-department order regardless of input order', () => {
  const groups = groupWorkspacesByDepartment([
    ws('personal-assistant'),
    ws('healer'),
    ws('funnels'),
    ws('marketing'),
  ]);
  assert.deepEqual(
    groups.map((g) => g.id),
    ['marketing-growth', 'technology-automation', 'quality-reliability', 'personal-assistance'],
  );
});

test('UI-04 resolves aliases before grouping (billing -> Finance & Legal)', () => {
  const groups = groupWorkspacesByDepartment([ws('billing'), ws('ceo')]);
  assert.deepEqual(groups.map((g) => g.id), ['leadership-planning', 'finance-legal']);
  const finance = groups.find((g) => g.id === 'finance-legal');
  assert.deepEqual(finance?.workspaces.map((w) => w.slug), ['billing']);
});

test('UI-04 puts client-created workspaces under "Your custom teams" last', () => {
  const groups = groupWorkspacesByDepartment([
    ws('my-invented-team', 'My Invented Team'),
    ws('sales'),
  ]);
  assert.deepEqual(groups.map((g) => g.id), ['sales-partnerships', 'custom']);
  assert.equal(groups[1].label, CUSTOM_TEAMS_LABEL);
  assert.equal(groups[1].label, 'Your custom teams');
  assert.deepEqual(groups[1].workspaces.map((w) => w.name), ['My Invented Team']);
});

test('UI-04 partitions every workspace exactly once and omits empty departments', () => {
  const input = [
    ws('graphics'),
    ws('video'),
    ws('sales'),
    ws('my-invented-team'),
    ws('research'),
  ];
  const groups = groupWorkspacesByDepartment(input);
  const placed = groups.flatMap((g) => g.workspaces.map((w) => w.id));
  assert.equal(placed.length, input.length);
  assert.deepEqual(new Set(placed), new Set(input.map((w) => w.id)));
  assert.equal(groups.some((g) => g.workspaces.length === 0), false);
  assert.deepEqual(
    groups.map((g) => g.id),
    ['leadership-planning', 'sales-partnerships', 'creative-media', 'custom'],
  );
});

test('UI-04 returns an empty list when there are no workspaces', () => {
  assert.deepEqual(groupWorkspacesByDepartment([]), []);
});
