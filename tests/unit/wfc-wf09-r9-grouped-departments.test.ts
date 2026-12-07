/**
 * R9-ROUTING (WF-09) — the ten-department listing carries its specialties
 * inside, one grouped helper every screen can read, and every old identifier
 * keeps landing in the same place.
 *
 * Master document section 2 / CC-04: ten departments, 30 standard specialties,
 * each specialty homed under exactly one department. The vendored group map is
 * the single source; this file pins the listing helper and the legacy-slug
 * contract so the screens and ingest can share it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEPARTMENTS,
  departmentOf,
  groupedDepartments,
  specialtiesOf,
} from '../../src/lib/routing/department-groups';
import { canonicalDeptSlug } from '../../src/lib/routing/canonical-slug';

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

test('[R9-ROUTING] groupedDepartments lists the ten in master order with specialties inside', () => {
  const groups = groupedDepartments();
  assert.equal(groups.length, 10);
  assert.deepEqual(groups.map((group) => group.id), TEN_IDS);

  for (const group of groups) {
    assert.equal(typeof group.label, 'string');
    assert.ok(group.label.length > 0, `${group.id} has a label`);
    assert.deepEqual(group.specialties, specialtiesOf(group.id), `${group.id} specialties`);
    assert.ok(group.specialties.length > 0, `${group.id} lists specialties inside`);
  }

  const all = groups.flatMap((group) => group.specialties);
  assert.equal(all.length, 29, 'the ten-card floor is 29 specialties (General Task, the 30th, sits in `general`)');
  assert.equal(new Set(all).size, 29, 'no specialty sits in two departments');
});

test('[R9-ROUTING] the helper returns a copy — mutating it never corrupts the listing', () => {
  const first = groupedDepartments();
  first[0].specialties.push('not-a-real-specialty');
  first.pop();
  const second = groupedDepartments();
  assert.equal(second.length, 10);
  assert.deepEqual(second[0].specialties, DEPARTMENTS.length ? specialtiesOf(second[0].id) : []);
});

test('[R9-ROUTING] every listed specialty homes back to the department that lists it', () => {
  for (const group of groupedDepartments()) {
    for (const specialty of group.specialties) {
      assert.equal(departmentOf(specialty), group.id, `${specialty} homes to ${group.id}`);
    }
  }
});

test('[R9-ROUTING] a department identifier is never itself a routable specialty (FX-12)', () => {
  for (const id of TEN_IDS) {
    assert.equal(departmentOf(id), 'custom', `${id} is a department, not an identity`);
  }
});

test('[R9-ROUTING] old identifiers keep landing in the same department', () => {
  const landing: Array<[string, string]> = [
    ['dept-marketing', 'marketing-growth'],
    ['marketing', 'marketing-growth'],
    ['social', 'marketing-growth'],
    ['paid-ads', 'marketing-growth'],
    ['comms', 'marketing-growth'],
    ['ceo', 'leadership-planning'],
    ['ceo-com', 'leadership-planning'],
    ['dept-ceo', 'leadership-planning'],
    ['master-orchestrator', 'leadership-planning'],
    ['sales', 'sales-partnerships'],
    ['webdev', 'technology-automation'],
    ['dept-webdev', 'technology-automation'],
    ['app-dev', 'technology-automation'],
    ['video-production', 'creative-media'],
    ['audio-production', 'creative-media'],
    ['billing', 'finance-legal'],
    ['legal-compliance', 'finance-legal'],
    ['support', 'customer-success'],
    ['customer-service', 'customer-success'],
    ['personal-assistant', 'personal-assistance'],
    ['general', 'general'], // DEC6 CORE-03: the catch-all now has its own department
    ['openclaw', 'quality-reliability'],
    // The vendored map carries security under Quality & Reliability (industry list).
    ['security', 'quality-reliability'],
    ['my-client-invented-team', 'custom'],
  ];
  for (const [sent, expected] of landing) {
    assert.equal(departmentOf(sent), expected, `${sent} still lands in ${expected}`);
  }
});

test('[R9-ROUTING] the slug normalizer behind those landings is unchanged', () => {
  const normalized: Array<[string, string]> = [
    ['dept-marketing', 'marketing'],
    ['DEPT-MARKETING', 'marketing'],
    ['dept-webdev', 'web-development'],
    ['web-dev', 'web-development'],
    ['ceo', 'master-orchestrator'],
    ['dept-ceo', 'master-orchestrator'],
    ['video-production', 'video'],
    ['audio-production', 'audio'],
    ['billing', 'billing-finance'],
    ['legal-compliance', 'legal'],
    ['support', 'customer-support'],
    ['my-custom-dept', 'my-custom-dept'],
  ];
  for (const [sent, expected] of normalized) {
    assert.equal(canonicalDeptSlug(sent), expected, `${sent} -> ${expected}`);
  }
});
