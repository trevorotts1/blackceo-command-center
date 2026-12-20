/**
 * The wire-contract check must judge the NEWEST openclaw on the box, not the
 * first one found. Beverly Grandison's box held a stale 2026.7.1-2 first on
 * PATH next to the live 2026.12.8; the stale one failed 3 contracts and the
 * update rolled back. Fake installs use versions far above any real one so a system openclaw on the test host cannot win. Fake installs prove which dist is chosen (the check stops
 * at "protocol-unimportable" and reports dist+version, which is all we need).
 * Run: node --test tests/unit/openclaw-contract-check-resolution.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/openclaw-contract-check.mjs');

function install(prefix: string, version: string) {
  const pkg = path.join(prefix, 'lib/node_modules/openclaw');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'openclaw', version }));
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(prefix, 'bin/openclaw'), '#!/bin/sh\n', { mode: 0o755 });
}

function check(home: string, pathFirst: string) {
  const r = spawnSync(process.execPath, [SCRIPT, '--json'], {
    cwd: home,
    encoding: 'utf8',
    env: { PATH: `${pathFirst}:/usr/bin:/bin:${path.dirname(process.execPath)}`, HOME: home },
  });
  return JSON.parse(r.stdout);
}

test('stale install first on PATH does not shadow the newer live install', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-contract-res-'));
  install(path.join(home, '.npm-global'), '2999.7.1-2');
  install(path.join(home, '.openclaw/npm-global'), '2999.12.8');
  const out = check(home, path.join(home, '.npm-global/bin'));
  assert.equal(out.version, '2999.12.8');
  assert.match(out.dist, /\.openclaw\/npm-global\/lib\/node_modules\/openclaw\/dist$/);
});

test('control: a single stale install is still the one checked (nothing is hidden)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-contract-res-'));
  install(path.join(home, '.npm-global'), '2999.7.1-2');
  const out = check(home, path.join(home, '.npm-global/bin'));
  assert.equal(out.version, '2999.7.1-2');
});

test('12 outranks 9 numerically, not as strings', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-contract-res-'));
  install(path.join(home, '.npm-global'), '2999.9.5');
  install(path.join(home, '.openclaw/npm-global'), '2999.12.8');
  assert.equal(check(home, path.join(home, '.npm-global/bin')).version, '2999.12.8');
});
