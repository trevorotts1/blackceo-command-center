/**
 * Audit fix 12 (5): every host page built in this project is reachable from
 * the podcast navigation, using the existing navigation pattern and the
 * existing access rules (host pages for signed-in viewers, ops pages for
 * operators only).
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/audit-fix-12-podcast-nav.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isActiveRoute, navItems } from '../../src/components/podcast/PodcastShell';

const HOST_PAGES = ['/podcast', '/podcast/queue', '/podcast/questions', '/podcast/roundtable'];
const OPERATOR_PAGES = ['/podcast/ops', '/podcast/ops/queue', '/podcast/ops/access', '/podcast/dropoff'];

function hrefs(operator: boolean): string[] {
  return navItems(operator).map((item) => item.href);
}

function staticHostRoutes(): string[] {
  const appDir = path.join(process.cwd(), 'src', 'app');
  const routes: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('[')) walk(full);
      } else if (entry.name === 'page.tsx') {
        const route = '/' + path.relative(appDir, dir).split(path.sep).join('/');
        if (route === '/podcast' || route.startsWith('/podcast/')) routes.push(route);
      }
    }
  };
  walk(appDir);
  return routes.sort();
}

test('client host navigation reaches every signed-in host page and no ops page', () => {
  const links = hrefs(false);
  for (const href of HOST_PAGES) assert.ok(links.includes(href), `client nav reaches ${href}`);
  for (const href of OPERATOR_PAGES) assert.equal(links.includes(href), false, `client nav hides ${href}`);
});

test('operator host navigation reaches every host page including ops pages', () => {
  const links = hrefs(true);
  for (const href of [...HOST_PAGES, ...OPERATOR_PAGES]) assert.ok(links.includes(href), `operator nav reaches ${href}`);
});

test('every static host page route is in the operator navigation', () => {
  const links = hrefs(true);
  const routes = staticHostRoutes();
  assert.ok(routes.length > 0, 'found host page routes');
  for (const route of routes) assert.ok(links.includes(route), `navigation reaches ${route}`);
});

test('every podcast nav link points at a real page and appears once', () => {
  for (const operator of [false, true]) {
    const links = hrefs(operator);
    assert.equal(new Set(links).size, links.length, 'no duplicate nav links');
    for (const href of links.filter((h) => h.startsWith('/podcast'))) {
      const page = path.join(process.cwd(), 'src', 'app', href.slice(1), 'page.tsx');
      assert.ok(fs.existsSync(page), `${href} has a page file`);
    }
  }
});

test('active route highlights only the matching podcast page', () => {
  assert.equal(isActiveRoute('/podcast', '/podcast'), true);
  assert.equal(isActiveRoute('/podcast/episodes/pj_1', '/podcast'), true);
  assert.equal(isActiveRoute('/podcast/questions', '/podcast'), false);
  assert.equal(isActiveRoute('/podcast/questions', '/podcast/questions'), true);
  assert.equal(isActiveRoute('/podcast/queue', '/podcast/queue'), true);
  assert.equal(isActiveRoute('/podcast/ops', '/podcast/ops'), true);
  assert.equal(isActiveRoute('/podcast/ops', '/podcast'), false);
  assert.equal(isActiveRoute('/podcast/ops/queue', '/podcast/ops'), false);
  assert.equal(isActiveRoute('/podcast/ops/queue', '/podcast/ops/queue'), true);
  assert.equal(isActiveRoute('/podcast/ops/access', '/podcast/ops/access'), true);
  assert.equal(isActiveRoute('/podcast/dropoff', '/podcast/dropoff'), true);
  assert.equal(isActiveRoute('/workspace', '/workspace'), true);
});
