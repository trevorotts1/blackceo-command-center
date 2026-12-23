/**
 * launchd-isolation-guard.test.ts — a test that can run the deploy, the
 * installer or the updater must load the launchd isolation.
 *
 * Those scripts end in `launchctl bootstrap gui/<uid>`, which replaces the live
 * watchdog job of whoever runs the test, whatever HOME says. The isolation is
 * tests/setup/no-real-launchctl.ts (one import) or .sh (one `source` line).
 *
 * The rule is on purpose simple: NAMING one of the scripts outside a comment is
 * enough to need the line. Loading it costs a test that only reads the script
 * nothing; guessing which tests "really run it" would miss the next one.
 *
 * Reads files only. tests/unit/launchd-isolation.test.sh is the behavioral half.
 *
 * Run: node --import tsx --test tests/unit/launchd-isolation-guard.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');

/** watchdog-cc.sh covers its installer too, and its self-heal runs the deploy. */
const REACHES_LAUNCHD = /\b(?:deploy|update|watchdog-cc|setup-tunnel-daemon|rescue-receiver-watchdog)\.sh\b|\blaunchctl\b/;
const LOADS_ISOLATION = {
  sh: /^\s*(?:source|\.)\s.*\/setup\/no-real-launchctl\.sh"?\s*$/,
  ts: /^\s*import\s+['"][./]+\/(?:tests\/)?setup\/no-real-launchctl['"]/,
};

const EXEMPT = new Set([
  'tests/unit/launchd-isolation-guard.test.ts', // this file: only reads
  'tests/unit/launchd-isolation.test.sh', // lets calls through to a recorder; refuses to run where launchctl is real
]);

const isTest = (f: string) =>
  /\.(?:sh|py|[cm]?[jt]sx?)$/.test(f) &&
  /^tests\/(?!setup\/|fixtures\/)|\.(?:test|spec|e2e)\.\w+$|(?:^|\/)test_[^/]*\.py$|^scripts\/smoke-|-proof\.\w+$/.test(f);

/** Null when the file is fine, else what is wrong with it. */
function problem(file: string, text: string): string | null {
  const kind = file.endsWith('.sh') ? 'sh' : 'ts';
  const lines = text.split('\n').map((l) => (/^\s*(?:#|\/\/|\/?\*)/.test(l) ? '' : l));
  const names = lines.findIndex((l) => REACHES_LAUNCHD.test(l.replace(LOADS_ISOLATION[kind], '')));
  if (names === -1) return null;
  const loads = lines.findIndex((l) => LOADS_ISOLATION[kind].test(l));
  if (loads === -1) return `line ${names + 1} names a script that reaches launchd, and nothing loads tests/setup/no-real-launchctl`;
  // Imports run before the module body wherever they stand; a shell line does not.
  if (kind === 'sh' && loads > names) return `line ${loads + 1} loads tests/setup/no-real-launchctl.sh after line ${names + 1} already named the script`;
  return null;
}

const repoFiles = execFileSync('git', ['-C', ROOT, 'ls-files', '-co', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 1 << 26 })
  .split('\n')
  .filter(Boolean);
const read = (f: string) => readFileSync(path.join(ROOT, f), 'utf8');

test('every test that names the deploy, the installer or the updater loads the launchd isolation', () => {
  const tests = repoFiles.filter((f) => isTest(f) && !EXEMPT.has(f));
  assert.ok(tests.includes('tests/unit/b2-atomic-deploy.test.ts'), 'the scan must see the deploy tests');
  const bad = tests.map((f) => [f, problem(f, read(f))] as const).filter(([, p]) => p);
  assert.deepEqual(bad.map(([f, p]) => `${f}: ${p}`), [],
    "add `import '../setup/no-real-launchctl';` or `source \"$(dirname \"${BASH_SOURCE[0]}\")/../setup/no-real-launchctl.sh\"`");
});

test('npm run test:unit and every vitest and playwright config load the launchd isolation', () => {
  assert.match(JSON.parse(read('package.json')).scripts['test:unit'], /^node (?:--import \S+ )*--import \.\/tests\/setup\/no-real-launchctl\.ts /);
  const configs = repoFiles.filter((f) => /^(?:vitest|playwright)\b[^/]*\.config\.\w+$/.test(f));
  assert.ok(configs.length > 0, 'the scan must see the test configs');
  assert.deepEqual(configs.filter((f) => !read(f).split('\n').some((l) => LOADS_ISOLATION.ts.test(l))), [],
    "add `import './tests/setup/no-real-launchctl';`");
});

test('the rule bites: a test that forgets, comments out or loads the isolation too late is reported', () => {
  const sh = 'source "$(dirname "${BASH_SOURCE[0]}")/../setup/no-real-launchctl.sh"';
  const ts = "import '../setup/no-real-launchctl';";
  assert.ok(problem('a.test.sh', 'bash scripts/atomic-deploy.sh'));
  assert.ok(problem('a.test.sh', `# ${sh}\nbash "$ROOT/scripts/install-watchdog-cc.sh"`));
  assert.ok(problem('a.test.sh', `bash update.sh\n${sh}`));
  assert.ok(problem('a.test.ts', "spawnSync('bash', [path.join('scripts', 'atomic-deploy.sh')])"));
  assert.ok(problem('a.test.ts', `// ${ts}\nspawnSync('launchctl', ['list'])`));
  assert.equal(problem('a.test.sh', `${sh}\nbash scripts/atomic-deploy.sh`), null);
  assert.equal(problem('a.test.ts', `${ts}\nspawnSync('bash', ['update.sh'])`), null);
  assert.equal(problem('a.test.sh', '# mentions update.sh in a comment only'), null);
});
