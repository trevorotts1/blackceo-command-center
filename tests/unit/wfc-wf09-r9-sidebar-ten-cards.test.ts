/**
 * R9-SIDEBAR (WF-09) — each named Command Center screen lists the ten
 * departments with their specialties inside, read from the one WF-09 routing
 * helper (`groupedDepartments`), never a re-declared copy.
 *
 * Screens under test:
 *   - src/components/AgentsSidebar.tsx   sidebarDepartmentCards
 *   - src/components/MissionQueue.tsx    boardDepartmentCards
 *   - src/components/TaskModal.tsx       taskModalDepartmentOptions
 *
 * Master document section 2 / CC-04: ten departments, 30 standard specialties,
 * every specialty homed under exactly one department.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  groupedDepartments,
  specialtiesOf,
} from '../../src/lib/routing/department-groups';
import { sidebarDepartmentCards } from '../../src/components/AgentsSidebar';
import { boardDepartmentCards } from '../../src/components/MissionQueue';
import { taskModalDepartmentOptions } from '../../src/components/TaskModal';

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

type Card = { id: string; label: string; specialties: string[] };

function assertTenCards(cards: Card[], screen: string): void {
  assert.equal(cards.length, 10, `${screen} lists ten cards`);
  assert.deepEqual(cards.map((c) => c.id), TEN_IDS, `${screen} uses master-document order`);
  for (const card of cards) {
    assert.equal(typeof card.label, 'string');
    assert.ok(card.label.length > 0, `${screen}: ${card.id} has a label`);
    assert.deepEqual(
      card.specialties,
      specialtiesOf(card.id),
      `${screen}: ${card.id} carries its own specialties inside`,
    );
    assert.ok(card.specialties.length > 0, `${screen}: ${card.id} lists specialties`);
  }
  const all = cards.flatMap((c) => c.specialties);
  assert.equal(all.length, 29, `${screen}: 29 ten-card specialties (General Task sits in general)`);
  assert.equal(new Set(all).size, 29, `${screen}: no specialty appears twice`);
}

function assertReadsSharedHelper(cards: Card[], screen: string): void {
  const shared = groupedDepartments();
  assert.deepEqual(
    cards.map(({ id, label, specialties }) => ({ id, label, specialties })),
    shared,
    `${screen} reads the WF-09 grouped listing, not a local copy`,
  );
  // Copies, not shared mutable state: a screen that sorts cannot corrupt another.
  cards[0].specialties.push('not-a-real-specialty');
  assert.equal(groupedDepartments()[0].specialties.includes('not-a-real-specialty'), false);
}

test('[R9-SIDEBAR] AgentsSidebar lists ten departments with specialties inside', () => {
  const cards = sidebarDepartmentCards();
  assertTenCards(cards, 'AgentsSidebar');
  assertReadsSharedHelper(cards, 'AgentsSidebar');
});

test('[R9-SIDEBAR] MissionQueue lists ten departments with specialties inside', () => {
  const cards = boardDepartmentCards();
  assertTenCards(cards, 'MissionQueue');
  assertReadsSharedHelper(cards, 'MissionQueue');
});

test('[R9-SIDEBAR] TaskModal department picker lists ten departments with specialties inside', () => {
  const cards = taskModalDepartmentOptions();
  assertTenCards(cards, 'TaskModal');
  assertReadsSharedHelper(cards, 'TaskModal');
});
