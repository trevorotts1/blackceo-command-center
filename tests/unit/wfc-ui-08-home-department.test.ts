/**
 * UI-08 — /sops/[id] shows the SOP's home department.
 *
 * The home department is the owning `department` recorded on the SOP row.
 * The SOP key (id/slug resolution and the slug shown on screen) and the link
 * (/sops/<id> plus the library back-link) are unchanged.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { homeDepartmentLabel } from '../../src/app/sops/[id]/_lib';

const repoRoot = path.resolve(__dirname, '..', '..');
const pagePath = path.join(repoRoot, 'src', 'app', 'sops', '[id]', 'page.tsx');
const pageSrc = fs.readFileSync(pagePath, 'utf-8');

test('homeDepartmentLabel resolves the owning identity to its home department', () => {
  assert.equal(homeDepartmentLabel('presentations'), 'Creative & Media');
  assert.equal(homeDepartmentLabel('sales'), 'Sales & Partnerships');
  assert.equal(homeDepartmentLabel('  billing  '), 'Finance & Legal');
});

test('homeDepartmentLabel never invents a home department', () => {
  assert.equal(homeDepartmentLabel(null), 'unassigned');
  assert.equal(homeDepartmentLabel(undefined), 'unassigned');
  assert.equal(homeDepartmentLabel('   '), 'unassigned');
  assert.equal(homeDepartmentLabel('made-up-thing'), 'Custom');
});

test('WS6 — a post-move home department id labels itself', () => {
  assert.equal(homeDepartmentLabel('marketing-growth'), 'Marketing & Growth');
  assert.equal(homeDepartmentLabel('finance-legal'), 'Finance & Legal');
  assert.equal(homeDepartmentLabel('general'), 'General');
  assert.equal(homeDepartmentLabel('custom'), 'Custom');
});

test('the page renders a labelled Home department line', () => {
  assert.match(pageSrc, /Home department:/);
  // WS6: after the move the home lives in home_department; the pre-move
  // `department` is the fallback for a row the migration has not reached.
  assert.match(pageSrc, /\{homeDepartmentLabel\(sop\.home_department \?\? sop\.department\)\}/);
});

test('the SOP key and link are unchanged', () => {
  // key: still resolves by id or slug and still shows the SOP slug
  assert.match(pageSrc, /fetch\(`\/api\/sops\/\$\{encodeURIComponent\(id\)\}`\)/);
  assert.match(pageSrc, /\{sop\.slug\}/);
  // link: the SOP library back-link is unchanged
  assert.match(pageSrc, /href="\/sops\/proposals"/);
});
