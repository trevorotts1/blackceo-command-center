/**
 * AFX-011 fix 11 (F24 guest pages): staff navigation never shows on a guest
 * page. The fixed bottom MobileNav hides on every /guest path, the same way
 * it hides on the interview and onboarding flows.
 *
 * Runner: node --import tsx --test tests/unit/afx011-mobile-nav-guest.test.ts
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hidesMobileNav } from '../../src/components/MobileNav';

test('staff bottom nav hides on every guest page', () => {
  assert.equal(hidesMobileNav('/guest'), true);
  assert.equal(hidesMobileNav('/guest/connect'), true);
  assert.equal(hidesMobileNav('/guest/abc123'), true);
  assert.equal(hidesMobileNav('/guest/abc123/questions'), true);
  assert.equal(hidesMobileNav('/guest/abc123/voice'), true);
  assert.equal(hidesMobileNav('/guest/abc123/progress'), true);
  assert.equal(hidesMobileNav('/interview/abc'), true);
  assert.equal(hidesMobileNav('/onboarding'), true);
});

test('staff bottom nav still shows on staff pages', () => {
  assert.equal(hidesMobileNav('/'), false);
  assert.equal(hidesMobileNav('/tasks/all'), false);
  assert.equal(hidesMobileNav('/podcast'), false);
  assert.equal(hidesMobileNav('/podcast/roundtable'), false);
  assert.equal(hidesMobileNav('/guestbook'), false, 'only the /guest route subtree is hidden');
  assert.equal(hidesMobileNav(null), false);
});

test('the MobileNav component uses the hide rule', () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'MobileNav.tsx'),
    'utf8',
  );
  assert.match(source, /if \(hidesMobileNav\(pathname\)\) \{\s*return null;/);
});
