/**
 * P-06 / R-07 — a keyword tie is not a confident answer.
 *
 * Offline: network denied; departments are passed in memory; the keyword
 * picker runs ALONE (`order: ['keyword']`, `tail: []`), so General Task here
 * can only come from the keyword picker being UNSURE.
 *
 * Proves:
 *  1. A legal contract request picks Legal from its keywords alone
 *     (indemnif / clause / nda).
 *  2. A bookkeeping request picks Billing / Finance from its keywords alone
 *     (bookkeep / reconcil / bank statement / payroll).
 *  3. A constructed two-way tie — both sides score 2, which is the confident
 *     floor on its own — returns General Task instead of whichever department
 *     sorting happened to put first.
 */
import '../setup/no-owner-telegram';
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDepartment } from '../../src/lib/routing/department-router';
import { DEFAULT_DEPARTMENTS, type DepartmentConfig } from '../../src/lib/routing/departments.config';

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('P-06 keyword fixture forbids network');
};
test.after(() => {
  globalThis.fetch = originalFetch;
});

function dept(id: string, name: string, keywords: string[]): DepartmentConfig {
  return { id, name, purpose: `${name} for the tie fixture`, keywords, agentRoles: [], priority: 8 } as DepartmentConfig;
}

test('a legal contract request picks Legal from its keywords alone', async () => {
  const pick = await pickDepartment(
    { title: 'Please review the indemnification clause in our new NDA', priority: 'medium' },
    [...DEFAULT_DEPARTMENTS],
    { order: ['keyword'], tail: [] },
  );
  assert.equal(pick.method, 'keyword');
  assert.equal(pick.department?.id, 'legal', pick.note);
});

test('a bookkeeping request picks Billing / Finance from its keywords alone', async () => {
  const pick = await pickDepartment(
    { title: 'Handle the bookkeeping, reconcile the bank statement, and run payroll', priority: 'medium' },
    [...DEFAULT_DEPARTMENTS],
    { order: ['keyword'], tail: [] },
  );
  assert.equal(pick.method, 'keyword');
  assert.equal(pick.department?.id, 'billing-finance', pick.note);
});

test('a constructed two-way keyword tie returns General Task, not sort order', async () => {
  // Each side scores 2 ("widget"/"gadget" + "shared term"): at the confident
  // floor, so only the tie rule can stop whichever one sorts first from winning.
  const tieOne = dept('tie-one', 'Tie One', ['widget', 'shared term']);
  const tieTwo = dept('tie-two', 'Tie Two', ['gadget', 'shared term']);
  const pick = await pickDepartment(
    { title: 'The widget and gadget request with a shared term', priority: 'medium' },
    [tieOne, tieTwo],
    { order: ['keyword'], tail: [] },
  );
  assert.equal(pick.method, 'general', pick.note);
  assert.equal(pick.department, null);
  assert.match(pick.note, /tie/i);
  assert.match(pick.note, /Tie One/);
  assert.match(pick.note, /Tie Two/);
});
