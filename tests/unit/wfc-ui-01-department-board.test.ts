/**
 * wfc-ui-01 — the interview DepartmentBoard is a TEN department view: each card
 * expands to its specialties, and the saved decision per specialty (the exact
 * shape record-dept-decision.sh writes into canonicalReconciliation.decisions)
 * rolls up to the card's three-state summary. Hide is never a decline.
 *
 * Drives the REAL exported buildDepartmentBoard() from
 * src/components/interview/DepartmentBoard.tsx — never a re-implementation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Relative on purpose: under `node --test` the tsx loader resolves the `@/`
// alias in a way that loses node_modules for the component's own imports.
import {
  buildDepartmentBoard,
  type SavedDecisionEntry,
} from '../../src/components/interview/DepartmentBoard';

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

/** The provenanced object the sanctioned writer stores per decision. */
function savedEntry(decision: string): SavedDecisionEntry & Record<string, string> {
  return {
    decision,
    source: 'owner-interview',
    decidedAt: '2026-12-03T19:45:00.000-05:00',
    decidedBy: 'owner',
    sessionId: 'session-1',
  };
}

test('the board renders exactly ten department cards, in section 2 order', () => {
  const cards = buildDepartmentBoard();
  assert.equal(cards.length, 10);
  assert.deepEqual(
    cards.map((card) => card.id),
    TEN_IDS,
  );
  for (const card of cards) {
    assert.ok(card.label.length > 0, `${card.id} has a label`);
  }
});

test('every specialty sits under exactly one department card (30 total, unique)', () => {
  const cards = buildDepartmentBoard();
  const specialtyIds = cards.flatMap((card) => card.specialties.map((s) => s.id));
  // DEC6 CORE-03: the ten-card view holds 29; General Task is the 30th, in `general`.
  assert.equal(specialtyIds.length, 29);
  assert.equal(new Set(specialtyIds).size, 29);

  const creative = cards.find((card) => card.id === 'creative-media');
  assert.ok(creative?.specialties.some((s) => s.id === 'graphics'));
});

test('with no saved decisions every specialty is kept (opt-out default)', () => {
  for (const card of buildDepartmentBoard()) {
    assert.equal(card.state, 'all', card.id);
    assert.equal(card.kept, card.total, card.id);
  }
});

test('a saved removal is read per specialty and rolls up to "some"', () => {
  const cards = buildDepartmentBoard({
    graphics: savedEntry('no'),
    video: savedEntry('yes'),
  });

  const creative = cards.find((card) => card.id === 'creative-media');
  assert.ok(creative);
  const graphics = creative.specialties.find((s) => s.id === 'graphics');
  assert.equal(graphics?.kept, false);
  assert.equal(creative.state, 'some');
  assert.equal(creative.kept, creative.total - 1);

  // A specialty saved as kept stays kept, and other cards are untouched.
  assert.equal(creative.specialties.find((s) => s.id === 'video')?.kept, true);
  assert.equal(
    cards.find((card) => card.id === 'marketing-growth')?.state,
    'all',
  );
});

test('removing every specialty of a card is "none"; a bare verb is honored', () => {
  const creative = buildDepartmentBoard().find((card) => card.id === 'creative-media');
  assert.ok(creative);
  const saved: Record<string, string> = {};
  for (const specialty of creative.specialties) saved[specialty.id] = 'no';

  const cards = buildDepartmentBoard(saved);
  const after = cards.find((card) => card.id === 'creative-media');
  assert.equal(after?.state, 'none');
  assert.equal(after?.kept, 0);
});

test('saved decision entries keep their exact writer shape (not rewritten)', () => {
  const entry = savedEntry('no');
  const snapshot = { ...entry };
  buildDepartmentBoard({ graphics: entry });
  assert.deepEqual(entry, snapshot);
  assert.deepEqual(Object.keys(entry).sort(), [
    'decidedAt',
    'decidedBy',
    'decision',
    'sessionId',
    'source',
  ]);
});
