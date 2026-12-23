/**
 * B.2 Atomic Deploy — fixture-based unit tests.
 *
 * PRD Addendum B, item B.2 (P0): "Deploys are atomic and self-verifying with
 * auto-rollback."
 *
 * These tests exercise the logic of atomic-deploy.sh via a shell fixture
 * harness written in TypeScript. They assert that:
 *
 *   1. A good deploy (build succeeds, health check exits 0) ends green on the
 *      new build — success receipt emitted, exit 0.
 *   2. A broken build (npm run build exits non-zero) aborts at pre-flight —
 *      live .next untouched, no rollback artifact consumed, exit 2.
 *   3. A deploy where the build succeeds but the health check exits 1
 *      (definitive NOT GREEN) triggers auto-rollback: .next.rollback restored,
 *      pm2 restarted, rollback health-checked, exit 1.
 *   4. A deploy where the health check exits 3 (UNKNOWN/transient) retries up
 *      to HEALTH_RETRIES times and exits 3 — NEVER triggers rollback.
 *   5. Pre-flight disk gate: build is refused when disk is below DISK_MIN_GB
 *      after cleanup, exit 2.
 *   6. Both the success receipt and the rollback receipt contain the
 *      health-check JSON (key invariant from B.2 spec).
 *   7. FALSE-GREEN GUARD: npm build fails (buildExitCode=1) + live .next/BUILD_ID
 *      present → script exits 2 (not 0), old BUILD_ID is unchanged, 'ATOMIC
 *      DEPLOY SUCCESS' never appears in output.
 *
 * HEALTH CHECK STUB WIRING: atomic-deploy.sh resolves the health check from
 * CC_HEALTH_CHECK_PATH env var (if set) or SCRIPT_DIR. The fixture writes
 * the stub to a temp file and passes its path via CC_HEALTH_CHECK_PATH so
 * the script uses it unconditionally, regardless of where atomic-deploy.sh
 * lives on disk.
 *
 * Run: node --import tsx --test tests/unit/b2-atomic-deploy.test.ts
 */

import '../setup/no-real-launchctl';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';

const testRequire = createRequire(import.meta.url);
const REAL_BETTER_SQLITE3_DIR = path.dirname(testRequire.resolve('better-sqlite3/package.json'));
const REAL_BINDINGS_DIR = path.dirname(testRequire.resolve('bindings/package.json'));
const REAL_FILE_URI_TO_PATH_DIR = path.dirname(testRequire.resolve('file-uri-to-path/package.json'));
const REAL_MV = execSync('command -v mv').toString().trim();

// ─── helpers ────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'b2-test-'));
}

/**
 * Write a GENUINELY valid (if trivial) SQLite database file at `dbPath` — not
 * a plain-text placeholder. FIX 34b (spec REV 3) added a REAL restore-
 * verification step to atomic-deploy.sh's Phase 1b: it opens the backup file
 * and runs `PRAGMA integrity_check` against it, refusing (exit 2) if the file
 * lacks the SQLite magic header or fails the check. Most fixtures never
 * noticed the old plain-text 'SQLite fixture' placeholder was never real
 * SQLite, because the base fixture's python3 stub is a no-op that drains
 * stdin and never actually runs the verifier (see the python3 stub comment
 * below). buildPortFightFixture() below deliberately wires REAL python3 (the
 * Phase 1d zombie-selector needs it), which — for the first time in this
 * file — also makes Phase 1b's verifier run for real, and it correctly
 * rejected the placeholder text as not-a-database. A real minimal database
 * satisfies the verifier the same way a real ~135MB LIVEDB does.
 */
function writeFixtureDb(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS fixture_marker (id INTEGER PRIMARY KEY)');
  } finally {
    db.close();
  }
}

function rmTmpDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function initializeFixtureGit(appDir: string, message = 'fixture baseline'): string {
  const git = (args: string[]) => {
    const result = spawnSync('git', ['-C', appDir, ...args], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0,
      `git ${args.join(' ')} failed in fixture ${appDir}: ${result.stderr}`);
    return (result.stdout ?? '').trim();
  };
  git(['init']);
  git(['add', 'package.json', 'package-lock.json']);
  if (existsSync(path.join(appDir, 'src'))) git(['add', 'src']);
  git(['-c', 'user.name=Command Center Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

/**
 * Build a self-contained fixture environment under `baseDir`:
 *   baseDir/
 *     app/                   ← fake APP_DIR
 *       .next/BUILD_ID       ← existing live build
 *       mission-control.db   ← fake DB
 *     bin/                   ← stub executables on PATH
 *       npm                  ← stub npm (configurable exit code + output)
 *       pm2                  ← stub pm2
 *       sqlite3              ← stub sqlite3
 *       df                   ← stub df
 *       curl                 ← stub curl
 *       python3              ← stub python3
 *       sleep                ← no-op stub (tests run fast)
 *     stubs/
 *       cc-health-check.sh   ← stub health check (injected via CC_HEALTH_CHECK_PATH)
 *
 * HEALTH CHECK STUB WIRING: the stub is written to baseDir/stubs/ and its path
 * is returned as `healthCheckStubPath`. The caller passes this via
 * CC_HEALTH_CHECK_PATH env var when invoking atomic-deploy.sh. The script reads
 * CC_HEALTH_CHECK_PATH before falling back to SCRIPT_DIR, so this wiring works
 * regardless of where atomic-deploy.sh lives on disk.
 */
interface FixtureConfig {
  /** Exit code stub npm build should return (0 = success) */
  buildExitCode?: number;
  /** Exit code stub cc-health-check.sh should return (0/1/3) */
  healthExitCode?: number;
  /** JSON string to emit from stub health check */
  healthJson?: string;
  /** Exit code for rollback health check (defaults to 0) */
  rollbackHealthExitCode?: number;
  /** Free disk GB to report from stub df (default 10) */
  freeDiskGb?: number;
  /** Whether to pre-create .next/BUILD_ID in app dir (simulates existing live build) */
  liveNextExists?: boolean;
  /**
   * Whether the pre-created .next (when liveNextExists=true) gets a BUILD_ID.
   * Set false to simulate a live .next that is already broken/partial (e.g.
   * left behind by some earlier failure, not necessarily this script) —
   * exercises the Phase 1c rollback-corruption guard. Default true.
   */
  liveNextHasBuildId?: boolean;
  /**
   * Pre-seed .next.rollback/BUILD_ID with a distinct marker ('good-rollback-
   * build-id') BEFORE the run, simulating a good rollback left over from a
   * previous deploy. Used to prove Phase 1c does not destroy it when the
   * current live .next is broken. Default false.
   */
  preExistingRollback?: boolean;
}

interface Fixture {
  baseDir: string;
  appDir: string;
  binDir: string;
  /** Absolute path to the stub cc-health-check.sh (injected via CC_HEALTH_CHECK_PATH) */
  healthCheckStubPath: string;
  /** Path to atomic-deploy.sh being tested */
  deployScript: string;
  cleanup(): void;
}

function buildFixture(cfg: FixtureConfig = {}): Fixture {
  const {
    buildExitCode = 0,
    healthExitCode = 0,
    healthJson = '{"green":true,"timestamp":"2026-06-10T00:00:00Z","checks":{}}',
    rollbackHealthExitCode = 0,
    freeDiskGb = 10,
    liveNextExists = true,
    liveNextHasBuildId = true,
    preExistingRollback = false,
  } = cfg;

  const baseDir = makeTmpDir();
  const appDir = path.join(baseDir, 'app');
  const binDir = path.join(baseDir, 'bin');
  const stubsDir = path.join(baseDir, 'stubs');
  mkdirSync(appDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stubsDir, { recursive: true });

  // Fake DB
  writeFixtureDb(path.join(appDir, 'mission-control.db'));
  mkdirSync(path.join(appDir, 'src'), { recursive: true });
  writeFileSync(path.join(appDir, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(appDir, 'package.json'), '{"name":"fixture","version":"1.0.0","build":"next build"}\n');
  writeFileSync(path.join(appDir, 'package-lock.json'), '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{}}\n');
  initializeFixtureGit(appDir);
  const createSqliteStub = (dir: string) => {
    mkdirSync(path.join(dir, 'node_modules', 'better-sqlite3'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules', 'better-sqlite3', 'package.json'), '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}\n');
    writeFileSync(path.join(dir, 'node_modules', 'better-sqlite3', 'index.js'), 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };\n');
  };
  createSqliteStub(appDir);

  // Existing live .next
  if (liveNextExists) {
    mkdirSync(path.join(appDir, '.next'), { recursive: true });
    if (liveNextHasBuildId) {
      writeFileSync(path.join(appDir, '.next', 'BUILD_ID'), 'old-build-id');
    }
  }

  // Pre-existing good rollback artifact (simulates a rollback left over from
  // a previous run) — used to prove Phase 1c never overwrites/destroys it
  // when the current live .next is broken.
  if (preExistingRollback) {
    mkdirSync(path.join(appDir, '.next.rollback'), { recursive: true });
    writeFileSync(path.join(appDir, '.next.rollback', 'BUILD_ID'), 'good-rollback-build-id');
  }

  // ── stub npm ────────────────────────────────────────────────────────────
  // When npm run build is called:
  // - if buildExitCode=0 and NEXT_DIST_DIR is set, write BUILD_ID there
  // - always write the exit code to BUILD_EXIT_FILE (the temp file the script reads)
  const npmStub = `#!/usr/bin/env bash
# Stub npm for B.2 fixture tests
if [[ "$1" == "ci" ]]; then
  mkdir -p node_modules/better-sqlite3
  printf '%s\n' '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}' > node_modules/better-sqlite3/package.json
  printf '%s\n' 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };' > node_modules/better-sqlite3/index.js
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  if [[ "${buildExitCode}" -eq 0 && -n "\${NEXT_DIST_DIR:-}" ]]; then
    mkdir -p "$NEXT_DIST_DIR"
    echo "new-build-id" > "$NEXT_DIST_DIR/BUILD_ID"
  fi
  # Write exit code to BUILD_EXIT_FILE so atomic-deploy.sh subshell captures it correctly
  if [[ -n "\${BUILD_EXIT_FILE:-}" ]]; then
    echo "${buildExitCode}" > "$BUILD_EXIT_FILE"
  fi
  exit ${buildExitCode}
fi
# npm cache clean and other commands succeed silently
exit 0
`;
  writeFileSync(path.join(binDir, 'npm'), npmStub, { mode: 0o755 });

  // ── stub pm2 ────────────────────────────────────────────────────────────
  const pm2Stub = `#!/usr/bin/env bash
# Stub pm2 for B.2 fixture tests
case "$1" in
  jlist) echo '[]' ;;
  list)  echo 'mission-control' ;;
  restart|reload|start|delete|stop) exit 0 ;;
  *) exit 0 ;;
esac
`;
  writeFileSync(path.join(binDir, 'pm2'), pm2Stub, { mode: 0o755 });

  // ── stub sqlite3 ─────────────────────────────────────────────────────────
  const sqlite3Stub = `#!/usr/bin/env bash
# Stub sqlite3 for B.2 fixture tests — always succeeds
exit 0
`;
  writeFileSync(path.join(binDir, 'sqlite3'), sqlite3Stub, { mode: 0o755 });

  // ── stub df ──────────────────────────────────────────────────────────────
  // Returns a df -k output with freeDiskGb of free space
  const freeKb = freeDiskGb * 1024 * 1024;
  const dfStub = `#!/usr/bin/env bash
# Stub df for B.2 fixture tests
echo "Filesystem     1K-blocks    Used  Available Use% Mounted on"
echo "/dev/sda1       20971520 1000000  ${freeKb}  10% /"
`;
  writeFileSync(path.join(binDir, 'df'), dfStub, { mode: 0o755 });

  // ── stub curl ────────────────────────────────────────────────────────────
  const curlStub = `#!/usr/bin/env bash
exit 0
`;
  writeFileSync(path.join(binDir, 'curl'), curlStub, { mode: 0o755 });

  // ── stub python3 ─────────────────────────────────────────────────────────
  // The shebang MUST NOT be `#!/usr/bin/env python3`: binDir is prepended to
  // PATH, so `env python3` would re-resolve to THIS stub itself → infinite exec
  // recursion. On Linux CI that hangs until the 60s spawnSync timeout (every
  // deploy fixture that reaches the DB-backup WAL flush then fails with the
  // wrong exit code); on macOS the fork-storm eventually aborts but still burns
  // minutes. Use bash instead — bash is NOT stubbed in binDir, so `env bash`
  // finds the real shell. atomic-deploy.sh calls python3 two ways, both
  // satisfied by "drain stdin, print nothing, exit 0":
  //   1) python3 - <db>            (WAL-flush heredoc; best-effort, `|| true`)
  //   2) pm2 jlist | python3 -s -c (non-canonical-app query; empty ⇒ none)
  const python3Stub = `#!/usr/bin/env bash
# Stub python3 for B.2 fixture tests — drain stdin, emit nothing (no
# non-canonical apps), never invoke a real interpreter.
cat >/dev/null 2>&1 || true
exit 0
`;
  writeFileSync(path.join(binDir, 'python3'), python3Stub, { mode: 0o755 });

  // ── stub sleep (no-op so tests run fast) ─────────────────────────────────
  const sleepStub = `#!/usr/bin/env bash
exit 0
`;
  writeFileSync(path.join(binDir, 'sleep'), sleepStub, { mode: 0o755 });

  // ── stub cc-health-check.sh ──────────────────────────────────────────────
  // Written to stubsDir; path injected via CC_HEALTH_CHECK_PATH env var.
  // atomic-deploy.sh checks CC_HEALTH_CHECK_PATH before falling back to
  // SCRIPT_DIR, so this stub is always picked up regardless of where
  // atomic-deploy.sh lives on disk.
  //
  // First call returns healthExitCode + healthJson.
  // Subsequent calls (rollback re-check) return rollbackHealthExitCode.
  // A counter file in baseDir tracks invocation count.
  const healthStubPath = path.join(stubsDir, 'cc-health-check.sh');
  const healthJsonEscaped = healthJson.replace(/'/g, "'\\''");
  const rollbackGreen = rollbackHealthExitCode === 0 ? 'true' : 'false';
  const healthStub = `#!/usr/bin/env bash
# Stub cc-health-check.sh for B.2 fixture tests
# Injected via CC_HEALTH_CHECK_PATH; never needs to live in SCRIPT_DIR.
COUNTER_FILE="${baseDir}/.health-call-count"
COUNT=0
if [[ -f "$COUNTER_FILE" ]]; then
  COUNT=$(cat "$COUNTER_FILE")
fi
COUNT=$((COUNT + 1))
echo "$COUNT" > "$COUNTER_FILE"

if [[ "$COUNT" -eq 1 ]]; then
  echo '${healthJsonEscaped}'
  exit ${healthExitCode}
else
  echo '{"green":${rollbackGreen},"timestamp":"2026-06-10T00:00:00Z","checks":{}}'
  exit ${rollbackHealthExitCode}
fi
`;
  writeFileSync(healthStubPath, healthStub, { mode: 0o755 });

  // ── resolve atomic-deploy.sh location ───────────────────────────────────
  const deployScript = path.join(process.cwd(), 'scripts', 'atomic-deploy.sh');

  return {
    baseDir, appDir, binDir,
    healthCheckStubPath: healthStubPath,
    deployScript,
    cleanup() { rmTmpDir(baseDir); },
  };
}

/**
 * Run atomic-deploy.sh with the fixture environment.
 * Returns { exitCode, stdout, stderr }.
 *
 * CC_HEALTH_CHECK_PATH is always set to fixture.healthCheckStubPath so
 * atomic-deploy.sh uses our stub instead of SCRIPT_DIR/cc-health-check.sh.
 * sleep is stubbed with a no-op in binDir so tests don't wait real seconds.
 */
function runDeploy(
  fixture: Fixture,
  extraEnv: Record<string, string> = {},
  opts: { pm2App?: string; revision?: string } = {},
): {
  exitCode: number; stdout: string; stderr: string;
} {
  const result = spawnSync(
    (() => {
      try { return execSync('/opt/homebrew/bin/bash --version >/dev/null 2>&1 && printf %s /opt/homebrew/bin/bash || command -v bash').toString().trim(); } catch { return '/opt/homebrew/bin/bash'; }
    })(),
    [fixture.deployScript,
      '--app-dir', fixture.appDir,
      '--pm2-app', opts.pm2App ?? 'mission-control',
      ...(opts.revision ? ['--revision', opts.revision] : []),
      '--port', '4000',
      '--disk-min-gb', '5',
      '--health-retries', '2',
      '--health-retry-wait', '0',
    ],
    {
      env: {
        ...process.env,
        PATH: `${fixture.binDir}:${process.env.PATH ?? ''}`,
        HOME: fixture.baseDir,
        // Inject health check stub path — atomic-deploy.sh reads CC_HEALTH_CHECK_PATH
        // before falling back to SCRIPT_DIR, so this always wins.
        CC_HEALTH_CHECK_PATH: fixture.healthCheckStubPath,
        CC_POST_SWITCH_WAIT: '0', // fixtures have no listener; skip the readiness poll
        ...extraEnv,
      },
      cwd: fixture.appDir,
      timeout: 60_000,
      encoding: 'utf8',
    },
  );

  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}


// ─── RR14 transaction regressions ─────────────────────────────────────────────

/**
 * Replace the fixture npm stub with one that gives the candidate its own
 * dependency identity. The stub can optionally snapshot the LIVE app's marker
 * while `npm run build` is executing, which is what exposes the old deploy's
 * mutation of APP_DIR/node_modules before the build completed.
 */
function useCandidateDependencyMarkerNpmStub(
  fixture: Fixture,
  opts: {
    buildExitCode?: number;
    ciExitCode?: number;
    observeLiveDependenciesTo?: string;
    npmCallsLog?: string;
  } = {},
): void {
  const buildExitCode = opts.buildExitCode ?? 0;
  const ciExitCode = opts.ciExitCode ?? 0;
  const observeLiveDependenciesTo = opts.observeLiveDependenciesTo ?? '';
  const npmCallsLog = opts.npmCallsLog ?? '';
  const npmStub = `#!/usr/bin/env bash
if [[ -n "${npmCallsLog}" ]]; then
  printf '%s\n' "$*" >> "${npmCallsLog}"
fi
if [[ "$1" == "ci" ]]; then
  if [[ -n "${observeLiveDependenciesTo}" ]]; then
    cat "${fixture.appDir}/node_modules/dependency-marker" > "${observeLiveDependenciesTo}"
  fi
  mkdir -p node_modules/better-sqlite3
  printf '%s\n' '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}' > node_modules/better-sqlite3/package.json
  printf '%s\n' 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };' > node_modules/better-sqlite3/index.js
  printf '%s\n' 'candidate' > node_modules/dependency-marker
  if [[ "${ciExitCode}" -ne 0 ]]; then
    exit ${ciExitCode}
  fi
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  if [[ -n "${observeLiveDependenciesTo}" ]]; then
    cat "${fixture.appDir}/node_modules/dependency-marker" > "${observeLiveDependenciesTo}"
  fi
  if [[ "${buildExitCode}" -eq 0 && -n "\${NEXT_DIST_DIR:-}" ]]; then
    mkdir -p "$NEXT_DIST_DIR"
    echo "new-build-id" > "$NEXT_DIST_DIR/BUILD_ID"
  fi
  if [[ -n "\${BUILD_EXIT_FILE:-}" ]]; then
    echo "${buildExitCode}" > "$BUILD_EXIT_FILE"
  fi
  exit ${buildExitCode}
fi
exit 0
`;
  writeFileSync(path.join(fixture.binDir, 'npm'), npmStub, { mode: 0o755 });
}

function dependencyMarkerPath(appDir: string): string {
  return path.join(appDir, 'node_modules', 'dependency-marker');
}

/**
 * Model PM2's actual behavior: `--update-env` merges the caller environment
 * into an already-persisted process environment, while an ordinary restart
 * uses that persisted environment. This is deliberately not an "assume unset"
 * stub: it proves whether the deploy reconciled a seeded stale NEXT_DIST_DIR.
 */
function usePersistedNextDistDirPm2Stub(fixture: Fixture, appName: string): {
  persistedValuePath: string;
  observedValuesPath: string;
} {
  const persistedValuePath = path.join(fixture.baseDir, 'pm2-next-dist-dir.txt');
  const observedValuesPath = path.join(fixture.baseDir, 'pm2-restart-next-dist-dir.log');
  writeFileSync(persistedValuePath, '/stale/.next.tmp.20260917\n');
  const pm2Stub = `#!/usr/bin/env bash
case "$1" in
  jlist) echo '[]' ;;
  list) echo '${appName}' ;;
  restart)
    if [[ "$3" == "--update-env" && -n "\${NEXT_DIST_DIR:-}" ]]; then
      printf '%s\\n' "$NEXT_DIST_DIR" > "${persistedValuePath}"
    fi
    cat "${persistedValuePath}" >> "${observedValuesPath}"
    exit 0
    ;;
  *) exit 0 ;;
esac
`;
  writeFileSync(path.join(fixture.binDir, 'pm2'), pm2Stub, { mode: 0o755 });
  return { persistedValuePath, observedValuesPath };
}

// ─── Spec Verify (a+fg): FALSE-GREEN guard ───────────────────────────────────

/**
 * FALSE-GREEN guard: npm build exits 1 + live .next/BUILD_ID present.
 * Script must exit 2 (pre-flight abort), old BUILD_ID must be unchanged,
 * and 'ATOMIC DEPLOY SUCCESS' must never appear in output.
 *
 * This is the primary false-green scenario from REDO #1: the pipe construction
 * 'npm run build ... | while ... done || true' previously masked the npm exit
 * code, and the fallback condition accepted the old BUILD_ID as the new build.
 */
test('Spec Verify (a+fg): broken build (npm exits 1) + live BUILD_ID → exit 2, old build untouched, no SUCCESS in output', async () => {
  const fixture = buildFixture({ buildExitCode: 1, liveNextExists: true });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    // Must exit 2 — pre-flight abort, not exit 0 (false-green) and not exit 1 (rollback)
    assert.strictEqual(exitCode, 2,
      `Expected exit 2 (pre-flight abort on build failure) but got exit ${exitCode}.\nstderr:\n${stderr}`);

    // Old BUILD_ID must still be 'old-build-id' — live .next must not have been swapped
    const liveNextBuildId = path.join(fixture.appDir, '.next', 'BUILD_ID');
    assert.ok(existsSync(liveNextBuildId), '.next/BUILD_ID must still exist after build failure');
    const currentBuildId = readFileSync(liveNextBuildId, 'utf8').trim();
    assert.strictEqual(currentBuildId, 'old-build-id',
      `BUILD_ID must remain 'old-build-id' after failed build, got '${currentBuildId}'`);

    // 'ATOMIC DEPLOY SUCCESS' must never appear in output
    assert.ok(
      !stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `ATOMIC DEPLOY SUCCESS must not appear in output when build failed.\nstderr:\n${stderr}`,
    );
  } finally {
    fixture.cleanup();
  }
});

// ─── Phase 1c rollback-corruption guard ─────────────────────────────────────

/**
 * ROLLBACK-CORRUPTION GUARD: if the live .next is already broken (no
 * BUILD_ID — e.g. left behind by an earlier failure, not necessarily this
 * script) AND a good rollback from a previous run already exists on disk,
 * Phase 1c must NOT overwrite that good rollback with the broken live .next.
 * Without this guard, simply re-running atomic-deploy.sh against an
 * already-broken box destroys the one remaining escape hatch before Phase 2
 * even attempts a new build — this is independent of whether the build that
 * follows succeeds or fails, so the build is forced to fail here (npm exits
 * 1) to freeze state right after Phase 1c and inspect the rollback artifact
 * before any later phase (Phase 5's on-success cleanup) could remove it.
 */
test('Rollback-corruption guard: live .next has no BUILD_ID (broken) → Phase 1c does not overwrite an existing good rollback', async () => {
  const fixture = buildFixture({
    buildExitCode: 1,
    liveNextExists: true,
    liveNextHasBuildId: false,
    preExistingRollback: true,
  });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    // Broken build (npm exits 1) still aborts pre-flight as usual.
    assert.strictEqual(exitCode, 2,
      `Expected exit 2 (pre-flight abort on build failure) but got exit ${exitCode}.\nstderr:\n${stderr}`);

    // The GOOD rollback that existed before this run must survive untouched —
    // Phase 1c must have refused to overwrite it with the broken live .next.
    const rollbackBuildId = path.join(fixture.appDir, '.next.rollback', 'BUILD_ID');
    assert.ok(existsSync(rollbackBuildId),
      '.next.rollback/BUILD_ID must still exist — the pre-existing good rollback must not be deleted');
    const currentRollbackBuildId = readFileSync(rollbackBuildId, 'utf8').trim();
    assert.strictEqual(currentRollbackBuildId, 'good-rollback-build-id',
      `Rollback must remain 'good-rollback-build-id' (the last known-good build); ` +
      `got '${currentRollbackBuildId}' — Phase 1c overwrote the good rollback with the broken live .next.`);
  } finally {
    fixture.cleanup();
  }
});

/**
 * Sanity companion: when the live .next IS a validated build (has a
 * BUILD_ID), Phase 1c's normal behavior — replace the rollback with the
 * current live build — must be unchanged by the guard.
 */
test('Rollback-corruption guard: live .next HAS a BUILD_ID → Phase 1c still refreshes the rollback normally', async () => {
  const fixture = buildFixture({
    buildExitCode: 1,
    liveNextExists: true,
    liveNextHasBuildId: true,
    preExistingRollback: true,
  });
  try {
    const { exitCode } = runDeploy(fixture);
    assert.strictEqual(exitCode, 2, 'broken build must still abort pre-flight');

    // The rollback should now reflect the (validated) live build, not the
    // stale pre-existing marker — normal Phase 1c refresh behavior.
    const rollbackBuildId = path.join(fixture.appDir, '.next.rollback', 'BUILD_ID');
    assert.ok(existsSync(rollbackBuildId), '.next.rollback/BUILD_ID must exist');
    const currentRollbackBuildId = readFileSync(rollbackBuildId, 'utf8').trim();
    assert.strictEqual(currentRollbackBuildId, 'old-build-id',
      `Expected the rollback to be refreshed from the validated live build ('old-build-id'), got '${currentRollbackBuildId}'`);
  } finally {
    fixture.cleanup();
  }
});

// ─── Spec Verify (b): good deploy ───────────────────────────────────────────

/**
 * Good deploy: build exits 0, health check exits 0.
 * Script must exit 0, new BUILD_ID installed, receipt contains health JSON.
 */
test('Spec Verify (b): good deploy (build ok, health ok) → exit 0, new BUILD_ID, receipt has health JSON', async () => {
  const healthJson = '{"green":true,"timestamp":"2026-06-10T00:00:00Z","checks":{"http":true}}';
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, healthJson, liveNextExists: true });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    assert.strictEqual(exitCode, 0,
      `Expected exit 0 (success) but got exit ${exitCode}.\nstderr:\n${stderr}`);

    // New BUILD_ID must be installed
    const liveNextBuildId = path.join(fixture.appDir, '.next', 'BUILD_ID');
    assert.ok(existsSync(liveNextBuildId), '.next/BUILD_ID must exist after good deploy');
    const installedBuildId = readFileSync(liveNextBuildId, 'utf8').trim();
    assert.strictEqual(installedBuildId, 'new-build-id',
      `Expected new BUILD_ID 'new-build-id' but got '${installedBuildId}'`);

    // Success receipt must appear
    assert.ok(
      stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `Success receipt must appear in output for a good deploy.\nstderr:\n${stderr}`,
    );
    // Receipt must contain health JSON
    assert.ok(
      stderr.includes('Health JSON') || stderr.includes('green'),
      `Receipt must contain health JSON for a good deploy.\nstderr:\n${stderr}`,
    );
  } finally {
    fixture.cleanup();
  }
});

// ─── Spec Verify (c): build ok + health exits 1 → rollback ─────────────────

/**
 * Build succeeds but health check exits 1 (definitive NOT GREEN).
 * Script must exit 1, auto-rollback fires, .next.rollback restored,
 * rollback receipt emitted in output.
 */
test('Spec Verify (c): build ok + health exits 1 → rollback fires, .next.rollback restored, exit 1', async () => {
  const failHealthJson = '{"green":false,"timestamp":"2026-06-10T00:00:00Z","checks":{"http":false}}';
  const fixture = buildFixture({
    buildExitCode: 0,
    healthExitCode: 1,
    healthJson: failHealthJson,
    rollbackHealthExitCode: 0,
    liveNextExists: true,
  });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    assert.strictEqual(exitCode, 1,
      `Expected exit 1 (rollback) but got exit ${exitCode}.\nstderr:\n${stderr}`);

    // Rollback receipt must be emitted
    assert.ok(
      stderr.includes('AUTO-ROLLBACK EXECUTED') || stderr.includes('ROLLBACK'),
      `Rollback receipt must appear in output when health check fails.\nstderr:\n${stderr}`,
    );

    // .next.rollback must exist (was created in Phase 1c and must survive)
    const rollbackDir = path.join(fixture.appDir, '.next.rollback');
    assert.ok(existsSync(rollbackDir), '.next.rollback must exist after rollback');

    // .next must have been restored (contains old-build-id from rollback)
    const liveNextBuildId = path.join(fixture.appDir, '.next', 'BUILD_ID');
    assert.ok(existsSync(liveNextBuildId), '.next/BUILD_ID must exist after rollback restore');
    const restoredBuildId = readFileSync(liveNextBuildId, 'utf8').trim();
    assert.strictEqual(restoredBuildId, 'old-build-id',
      `Expected rollback to restore 'old-build-id' but got '${restoredBuildId}'`);

    // Receipt must contain both deploy and rollback health JSON
    assert.ok(
      stderr.includes('Deploy health JSON') || stderr.includes('failed build'),
      `Rollback receipt must include deploy health JSON.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('Rollback health JSON') || stderr.includes('restored build'),
      `Rollback receipt must include rollback health JSON.\nstderr:\n${stderr}`,
    );
  } finally {
    fixture.cleanup();
  }
});

// A restored app still inside its startup grace answers exit 3. Judging it once,
// 5 s after the switch, left a healthy rollback stuck in ROLLBACK_VERIFY_FAILED
// and every later deploy refused.
test('Rollback verify polls through the startup grace: exit 3 then green → ROLLED_BACK_VERIFIED', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 1, rollbackHealthExitCode: 0, liveNextExists: true });
  writeFileSync(fixture.healthCheckStubPath, `#!/usr/bin/env bash
C="${fixture.baseDir}/.health-call-count"; N=$(( $(cat "$C" 2>/dev/null || echo 0) + 1 )); echo "$N" > "$C"
case "$N" in 1) echo '{"pass":false}'; exit 1;; 2) echo '{"pass":false,"indeterminate":true}'; exit 3;; *) echo '{"pass":true}'; exit 0;; esac
`, { mode: 0o755 });
  try {
    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 1, stderr);
    assert.ok(stderr.includes('Rollback verified'), `rollback must verify once the grace passes.\nstderr:\n${stderr}`);
    assert.ok(!stderr.includes('ROLLBACK DID NOT COMPLETE'), stderr);
    assert.ok(!existsSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json')),
      'a verified rollback archives its receipt; nothing may block the next deploy');
  } finally {
    fixture.cleanup();
  }
});

// The live source stays on the failed target after a rollback, so cc-start serves
// the restored build only when .deploy-rollback-state.json vouches for it (PRES-046).
// Written after the pm2 switch, the restored app was refused (exit 78), rollback
// health never went green, and the box stuck in ROLLBACK_VERIFY_FAILED.
test('Rollback receipt is on disk before the restored release is started', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 1, rollbackHealthExitCode: 0, liveNextExists: true });
  const receipt = path.join(fixture.appDir, '.deploy-rollback-state.json');
  writeFileSync(fixture.healthCheckStubPath, `#!/usr/bin/env bash
C="${fixture.baseDir}/.health-call-count"; N=$(( $(cat "$C" 2>/dev/null || echo 0) + 1 )); echo "$N" > "$C"
[ "$N" -eq 1 ] && { echo '{"pass":false}'; exit 1; }
# cc-start: no receipt for the older build -> refused, server unreachable
[ -f "${receipt}" ] || { echo '{"pass":false,"indeterminate":true,"detail":"server unreachable"}'; exit 3; }
echo '{"pass":true}'; exit 0
`, { mode: 0o755 });
  try {
    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 1, stderr);
    assert.ok(stderr.includes('Rollback verified'), `the restored release must start and verify.\nstderr:\n${stderr}`);
    assert.ok(!stderr.includes('ROLLBACK DID NOT COMPLETE'), stderr);
    assert.ok(existsSync(receipt), 'the rollback receipt stays: the box is serving the prior release');
  } finally {
    fixture.cleanup();
  }
});

// update.sh runs atomic-deploy.sh from a temp copy of the target's scripts/. The
// health check then only knows the app through --canonical-dir: without it, it
// reads .env.local beside the copy, probes 127.0.0.1 and a tenant-walled app
// answers 403 unregistered_hostname -- the deploy AND its rollback fail.
test('The health check is always told the app dir (a tenant-walled app run from a copied scripts dir)', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, rollbackHealthExitCode: 0, liveNextExists: true });
  writeFileSync(fixture.healthCheckStubPath, `#!/usr/bin/env bash
want="${fixture.appDir}"; got=""
while [ $# -gt 0 ]; do [ "$1" = --canonical-dir ] && got="$2"; shift; done
[ "$got" = "$want" ] && { echo '{"pass":true}'; exit 0; }
echo '{"pass":false,"outside_in_asset":{"pass":false,"asset_ref":"none"},"detail":"403 unregistered_hostname"}'; exit 1
`, { mode: 0o755 });
  try {
    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 0, `a healthy tenant-walled app must deploy green.\nstderr:\n${stderr}`);
    assert.ok(!stderr.includes('ROLLBACK'), stderr);
  } finally {
    fixture.cleanup();
  }
});

// ─── Spec Verify (d): health exits 3 → retry, no rollback, exit 3 ───────────

/**
 * Health check exits 3 (UNKNOWN/transient) on all retry attempts.
 * Script must exit 3, NO rollback triggered, new build remains in .next.
 */
test('Spec Verify (d): health exits 3 (all retries) → exit 3, no rollback, new build stays live', async () => {
  const unknownHealthJson = '{"green":null,"timestamp":"2026-06-10T00:00:00Z","checks":{}}';
  const fixture = buildFixture({
    buildExitCode: 0,
    healthExitCode: 3,
    healthJson: unknownHealthJson,
    rollbackHealthExitCode: 3, // Every UNKNOWN retry must stay UNKNOWN
    liveNextExists: true,
  });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    assert.strictEqual(exitCode, 3,
      `Expected exit 3 (UNKNOWN after retries) but got exit ${exitCode}.\nstderr:\n${stderr}`);

    // Rollback must NOT have fired
    assert.ok(
      !stderr.includes('AUTO-ROLLBACK EXECUTED'),
      `Rollback must NOT fire on exit-3 UNKNOWN state.\nstderr:\n${stderr}`,
    );

    // New build must still be in .next (deploy is NOT rolled back on exit 3)
    const liveNextBuildId = path.join(fixture.appDir, '.next', 'BUILD_ID');
    if (existsSync(liveNextBuildId)) {
      const currentBuildId = readFileSync(liveNextBuildId, 'utf8').trim();
      assert.strictEqual(currentBuildId, 'new-build-id',
        'New build must stay live on exit-3 (no rollback on UNKNOWN)');
    }

    // UNKNOWN receipt must be emitted
    assert.ok(
      stderr.includes('UNKNOWN') || stderr.includes('exit 3'),
      `UNKNOWN receipt must appear in output for exit-3 state.\nstderr:\n${stderr}`,
    );
  } finally {
    fixture.cleanup();
  }
});


// ─── RR14: candidate preparation must not mutate the live release ────────────

test('RR14: failing candidate preparation/build never mutates the live release or service', async () => {
  const fixture = buildFixture({ buildExitCode: 1, liveNextExists: true });
  const observedLiveDependencies = path.join(fixture.baseDir, 'build-time-live-node_modules.txt');
  const pm2CallsLog = path.join(fixture.baseDir, 'pm2-failed-build-calls.log');
  try {
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'live\n');
    mkdirSync(path.join(fixture.appDir, 'src'), { recursive: true });
    const liveSourceMarker = path.join(fixture.appDir, 'src', 'rr14-live-marker.ts');
    writeFileSync(liveSourceMarker, 'export const liveSource = true;\n');
    useCandidateDependencyMarkerNpmStub(fixture, {
      buildExitCode: 1,
      observeLiveDependenciesTo: observedLiveDependencies,
    });
    writeFileSync(path.join(fixture.binDir, 'pm2'), `#!/usr/bin/env bash
echo "$@" >> "${pm2CallsLog}"
case "$1" in
  jlist) echo '[]' ;;
  list) echo 'mission-control' ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture, {
      CC_TEST_APP_DIR: fixture.appDir,
      CC_TEST_OBSERVE_LIVE_DEPS: observedLiveDependencies,
    });

    assert.strictEqual(exitCode, 2,
      `Expected a failed candidate build to abort with exit 2, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.strictEqual(
      readFileSync(observedLiveDependencies, 'utf8').trim(),
      'live',
      'The live APP_DIR/node_modules was replaced with candidate dependencies while the build ran. ' +
      'The observed value proves candidate preparation mutated the running release.',
    );
    assert.strictEqual(
      readFileSync(dependencyMarkerPath(fixture.appDir), 'utf8').trim(),
      'live',
      'The final restored marker may look correct, but the build-time marker above must prove the live tree was never swapped.',
    );
    assert.strictEqual(
      readFileSync(liveSourceMarker, 'utf8'),
      'export const liveSource = true;\n',
      'A failed candidate build must leave live source content unchanged.',
    );
    const pm2Calls = existsSync(pm2CallsLog)
      ? readFileSync(pm2CallsLog, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
      : [];
    const serviceMutations = pm2Calls.filter((call) => /^(restart|reload|start|delete|stop)\b/.test(call));
    assert.deepStrictEqual(serviceMutations, [],
      `A failed candidate build must not mutate the running PM2 service. Calls: ${JSON.stringify(pm2Calls)}`);
  } finally {
    fixture.cleanup();
  }
});

test('RR14: UNKNOWN keeps the complete candidate artifact and dependency tree together', async () => {
  const fixture = buildFixture({
    buildExitCode: 0,
    healthExitCode: 3,
    healthJson: '{"green":null,"timestamp":"2026-09-17T00:00:00Z","checks":{}}',
    rollbackHealthExitCode: 3,
    liveNextExists: true,
  });
  try {
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'live\n');
    useCandidateDependencyMarkerNpmStub(fixture);

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 3,
      `Expected UNKNOWN exit 3, got ${exitCode}.\nstderr:\n${stderr}`);

    const liveBuildId = readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim();
    assert.strictEqual(liveBuildId, 'new-build-id',
      `UNKNOWN kept the candidate artifact (${liveBuildId}) but must also keep candidate dependencies.`);
    assert.strictEqual(
      readFileSync(dependencyMarkerPath(fixture.appDir), 'utf8').trim(),
      'candidate',
      `UNKNOWN left a mixed state: candidate BUILD_ID=${liveBuildId} with the previous dependency tree.`,
    );
  } finally {
    fixture.cleanup();
  }
});



test('RR14-CRITICAL: failed PM2 switch with an old healthy process never reports green', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const healthCallsLog = path.join(fixture.baseDir, 'pm2-switch-failure-health-calls.log');
  try {
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'live\n');
    useCandidateDependencyMarkerNpmStub(fixture);
    writeFileSync(path.join(fixture.binDir, 'pm2'), `#!/usr/bin/env bash
case "$1" in
  jlist) echo '[]' ;;
  list) echo 'mission-control' ;;
  restart|reload|start) exit 1 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
    writeFileSync(fixture.healthCheckStubPath, `#!/usr/bin/env bash
echo call >> "${healthCallsLog}"
echo '{"green":true,"timestamp":"2026-09-17T00:00:00Z","checks":{}}'
exit 0
`, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 1,
      `A failed PM2 switch must fail the deploy, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(!stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `A failed PM2 switch must never emit success.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('PM2 switch FAILED'),
      `The deploy must name the failed PM2 switch.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('ROLLBACK DID NOT COMPLETE'),
      `Rollback service verification must be truthful after a failed PM2 switch.\nstderr:\n${stderr}`);
    assert.ok(!existsSync(healthCallsLog),
      'The health check must not run after PM2 switch failure; an old healthy process could produce a false green.');

    assert.strictEqual(
      readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim(),
      'old-build-id',
      'The complete prior artifact must be restored after a failed PM2 switch.');
    assert.strictEqual(
      readFileSync(dependencyMarkerPath(fixture.appDir), 'utf8').trim(),
      'live',
      'The complete prior dependency tree must be restored after a failed PM2 switch.');
    assert.ok(existsSync(path.join(fixture.appDir, '.next.rollback')),
      'Rollback material must remain available when service verification fails.');
    const transaction = JSON.parse(
      readFileSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json'), 'utf8'),
    ) as Record<string, string>;
    assert.strictEqual(transaction.phase, 'ROLLBACK_VERIFY_FAILED',
      `A failed rollback service switch must persist its unverified phase, got ${transaction.phase}.`);
  } finally {
    fixture.cleanup();
  }
});

test('RR14-CRITICAL: restore-move failure is reported and never claimed recovered', async () => {
  const fixture = buildFixture({
    buildExitCode: 0,
    healthExitCode: 1,
    healthJson: '{"green":false,"timestamp":"2026-09-17T00:00:00Z","checks":{}}',
    rollbackHealthExitCode: 0,
    liveNextExists: true,
  });
  try {
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'live\n');
    useCandidateDependencyMarkerNpmStub(fixture);
    writeFileSync(path.join(fixture.binDir, 'mv'), `#!/usr/bin/env bash
if [[ "$1" == "${fixture.appDir}/.node_modules.rollback."* && "$2" == "${fixture.appDir}/node_modules" ]]; then
  exit 1
fi
exec "${REAL_MV}" "$@"
`, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 1,
      `A restore-move failure must fail the deploy, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('dependency rollback FAILED'),
      `The receipt must name the actual dependency restoration failure.\nstderr:\n${stderr}`);
    assert.ok(!stderr.includes('Rollback verified'),
      `A failed restore move must never claim verified rollback.\nstderr:\n${stderr}`);

    assert.strictEqual(
      readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim(),
      'new-build-id',
      'After a failed dependency restore, the candidate artifact must be recovered.');
    assert.strictEqual(
      readFileSync(dependencyMarkerPath(fixture.appDir), 'utf8').trim(),
      'candidate',
      'After a failed dependency restore, the candidate dependency tree must be recovered.');
    assert.ok(existsSync(path.join(fixture.appDir, '.next.rollback')),
      'Rollback material must remain available after a failed restore move.');
  } finally {
    fixture.cleanup();
  }
});


test('RR14-CRITICAL: transaction receipt is persisted before the first live dependency move', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const receiptAtMove = path.join(fixture.baseDir, 'receipt-at-first-live-move.json');
  try {
    useCandidateDependencyMarkerNpmStub(fixture);
    writeFileSync(path.join(fixture.binDir, 'mv'), `#!/usr/bin/env bash
if [[ "$1" == "${fixture.appDir}/node_modules" && "$2" == "${fixture.appDir}/.node_modules.rollback."* ]]; then
  cp "${fixture.appDir}/.atomic-deploy-transaction.json" "${receiptAtMove}"
fi
exec "${REAL_MV}" "$@"
`, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 0,
      `Receipt-capture deploy should succeed, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(existsSync(receiptAtMove),
      'The mv stub must capture the transaction receipt at the first live dependency move.');
    const receipt = JSON.parse(readFileSync(receiptAtMove, 'utf8')) as Record<string, string>;
    assert.strictEqual(receipt.phase, 'PROMOTING',
      `Receipt must be persisted as PROMOTING before live moves, got ${receipt.phase}.`);
    assert.match(receipt.previous_deps_backup ?? '', /(^|\/)\.node_modules\.rollback\./,
      'Receipt must record the previous dependency backup before moving live dependencies.');
    assert.ok(receipt.release_dir,
      'Receipt must record the candidate release directory before live moves.');
    assert.ok(receipt.previous_next_park,
      'Receipt must record the previous artifact park before live moves.');
    assert.ok(receipt.revision,
      'Receipt must record the explicit revision before live moves.');
  } finally {
    fixture.cleanup();
  }
});

test('RR14-HIGH: invalid requested revision fails before candidate preparation or live mutation', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  try {
    const { exitCode, stderr } = runDeploy(fixture, {}, { revision: '0123456789abcdef0123456789abcdef01234567' });
    assert.strictEqual(exitCode, 2,
      `An invalid revision must fail pre-flight, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('not a valid commit'),
      `The receipt must name the invalid requested revision.\nstderr:\n${stderr}`);
    assert.strictEqual(
      readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim(),
      'old-build-id',
      'An invalid revision must not mutate the live artifact.');
    assert.ok(!existsSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json')),
      'No transaction receipt should be created for an invalid revision.');
  } finally {
    fixture.cleanup();
  }
});

test('RR14-CRITICAL: hard-crash receipt reconciles an abandoned promotion from disk', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const releaseDir = path.join(fixture.appDir, '.release-candidate.crash');
  const previousNext = path.join(fixture.appDir, '.next.old.crash');
  const previousDeps = path.join(fixture.appDir, '.node_modules.rollback.crash');
  try {
    spawnSync('mv', [path.join(fixture.appDir, '.next'), previousNext], { stdio: 'ignore' });
    mkdirSync(path.join(fixture.appDir, '.next'), { recursive: true });
    writeFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'candidate-build-id');
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'candidate\n');
    mkdirSync(previousDeps, { recursive: true });
    writeFileSync(path.join(previousDeps, 'dependency-marker'), 'live\n');
    const revision = execSync(`git -C ${fixture.appDir} rev-parse HEAD`).toString().trim();
    writeFileSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json'), JSON.stringify({
      schema: 'atomic-deploy-transaction/1',
      phase: 'PROMOTING',
      revision,
      release_dir: releaseDir,
      previous_deps_backup: previousDeps,
      previous_next_park: previousNext,
      candidate_next_park: '',
      candidate_deps_park: '',
      build_id: 'candidate-build-id',
      pid: 999999,
      updated_at: '2026-09-17T00:00:00.000Z',
    }, null, 2));

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 0,
      `Recovery should allow the new deploy to proceed green, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('Previous complete release recovered from abandoned promotion.'),
      `The next run must reconcile the recorded PROMOTING phase.\nstderr:\n${stderr}`);
    assert.ok(!existsSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json')),
      'The active transaction receipt must be reconciled and archived.');
    assert.strictEqual(
      readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim(),
      'new-build-id',
      'The reconciling deploy must finish with its verified candidate artifact.');
  } finally {
    fixture.cleanup();
  }
});




test('RR14-CRITICAL: first-deploy hard crash after candidate promotion preserves the complete candidate', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: false });
  const previousDeps = path.join(fixture.appDir, '.node_modules.rollback.first-crash');
  try {
    mkdirSync(path.join(fixture.appDir, '.next'), { recursive: true });
    writeFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'candidate-hard-crash');
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'candidate\n');
    mkdirSync(previousDeps, { recursive: true });
    writeFileSync(path.join(previousDeps, 'dependency-marker'), 'previous\n');
    const revision = execSync(`git -C ${fixture.appDir} rev-parse HEAD`).toString().trim();
    writeFileSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json'), JSON.stringify({
      schema: 'atomic-deploy-transaction/1',
      phase: 'PROMOTING',
      revision,
      release_dir: path.join(fixture.appDir, '.release-candidate.first-crash'),
      previous_deps_backup: previousDeps,
      previous_next_park: '',
      candidate_next_park: '',
      candidate_deps_park: '',
      build_id: 'candidate-hard-crash',
      pid: 999999,
      updated_at: '2026-09-17T00:00:00.000Z',
    }, null, 2));

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 0,
      `First-deploy crash recovery should allow a green redeploy, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('Complete candidate release was already promoted; preserving it'),
      `Recovery must preserve the complete first-deploy candidate, not pair it with previous dependencies.\nstderr:\n${stderr}`);
    assert.ok(existsSync(previousDeps),
      'The pre-promotion dependency backup must remain retained as rollback material.');
    assert.ok(!existsSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json')),
      'The reconciled transaction receipt must be archived.');
  } finally {
    fixture.cleanup();
  }
});

test('RR14-CRITICAL: hard-crash SERVICE_SWITCH receipt refuses an unknown service outcome', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const receiptPath = path.join(fixture.appDir, '.atomic-deploy-transaction.json');
  try {
    const revision = execSync(`git -C ${fixture.appDir} rev-parse HEAD`).toString().trim();
    writeFileSync(receiptPath, JSON.stringify({
      schema: 'atomic-deploy-transaction/1',
      phase: 'SERVICE_SWITCH',
      revision,
      release_dir: path.join(fixture.appDir, '.release-candidate.crash'),
      previous_deps_backup: path.join(fixture.appDir, '.node_modules.rollback.crash'),
      previous_next_park: '',
      candidate_next_park: '',
      candidate_deps_park: '',
      build_id: 'new-build-id',
      pid: 999999,
      updated_at: '2026-09-17T00:00:00.000Z',
    }, null, 2));

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 2,
      `An unknown PM2 switch outcome must refuse a new deploy, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('PM2 switch outcome is unknown'),
      `Reconciliation must name the unknown service-switch phase.\nstderr:\n${stderr}`);
    assert.ok(existsSync(receiptPath),
      'The SERVICE_SWITCH receipt must be retained for manual verification.');
  } finally {
    fixture.cleanup();
  }
});

test('RR14-CRITICAL: hard-crash ROLLING_BACK_DEPS receipt restores both candidate halves', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const candidateNext = path.join(fixture.appDir, '.next.candidate.crash');
  const candidateDeps = path.join(fixture.appDir, '.node_modules.candidate.crash');
  const previousDeps = path.join(fixture.appDir, '.node_modules.rollback.crash');
  try {
    useCandidateDependencyMarkerNpmStub(fixture);
    // Simulate the durable state after the prior artifact was installed and
    // candidate dependencies were parked, but before the transaction reached
    // ROLLED_BACK. The live tree is previous; both candidate halves are parked.
    mkdirSync(candidateNext, { recursive: true });
    writeFileSync(path.join(candidateNext, 'BUILD_ID'), 'new-build-id');
    mkdirSync(candidateDeps, { recursive: true });
    writeFileSync(path.join(candidateDeps, 'dependency-marker'), 'candidate\n');
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'live\n');
    const revision = execSync(`git -C ${fixture.appDir} rev-parse HEAD`).toString().trim();
    writeFileSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json'), JSON.stringify({
      schema: 'atomic-deploy-transaction/1',
      phase: 'ROLLING_BACK_DEPS',
      revision,
      release_dir: path.join(fixture.appDir, '.release-candidate.crash'),
      previous_deps_backup: previousDeps,
      previous_next_park: '',
      candidate_next_park: candidateNext,
      candidate_deps_park: candidateDeps,
      build_id: 'new-build-id',
      pid: 999999,
      updated_at: '2026-09-17T00:00:00.000Z',
    }, null, 2));

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 0,
      `Dependency-phase crash recovery should allow a green redeploy, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('Recovered candidate artifact'),
      `Recovery must restore the recorded candidate artifact park.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('Recovered candidate dependencies'),
      `Recovery must restore the recorded candidate dependency park.\nstderr:\n${stderr}`);
    assert.strictEqual(
      readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim(),
      'new-build-id',
      'The reconciled candidate artifact must be live.');
    assert.strictEqual(
      readFileSync(dependencyMarkerPath(fixture.appDir), 'utf8').trim(),
      'candidate',
      'The reconciled candidate dependency tree must be live.');
    assert.ok(!existsSync(path.join(fixture.appDir, '.atomic-deploy-transaction.json')),
      'The active receipt must be archived after successful reconciliation.');
  } finally {
    fixture.cleanup();
  }
});

test('RR14-HIGH: candidate preparation uses the explicit SHA, not the dirty live tree', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const sourcePath = path.join(fixture.appDir, 'src', 'a.ts');
  try {
    writeFileSync(sourcePath, 'export const a = 2;\n');
    let result = spawnSync('git', ['-C', fixture.appDir, 'add', 'src/a.ts'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    result = spawnSync('git', ['-C', fixture.appDir, '-c', 'user.name=Command Center Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'explicit target'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const targetRevision = execSync(`git -C ${fixture.appDir} rev-parse HEAD`).toString().trim();
    writeFileSync(sourcePath, 'export const a = 3; // dirty live tree\n');

    writeFileSync(path.join(fixture.binDir, 'npm'), `#!/usr/bin/env bash
if [[ "$1" == "ci" ]]; then
  mkdir -p node_modules/better-sqlite3
  printf '%s\\n' '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}' > node_modules/better-sqlite3/package.json
  printf '%s\\n' 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };' > node_modules/better-sqlite3/index.js
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  mkdir -p "$NEXT_DIST_DIR"
  echo "new-build-id" > "$NEXT_DIST_DIR/BUILD_ID"
  cp "$PWD/src/a.ts" "$NEXT_DIST_DIR/source.ts"
  echo 0 > "$BUILD_EXIT_FILE"
  exit 0
fi
exit 0
`, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture, {}, { revision: targetRevision });
    assert.strictEqual(exitCode, 0,
      `Explicit-SHA deploy should succeed, got ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes(`Verified deploy revision: ${targetRevision}`),
      `The deploy must verify the requested revision.\nstderr:\n${stderr}`);

    assert.strictEqual(
      readFileSync(path.join(fixture.appDir, '.next', 'source.ts'), 'utf8'),
      'export const a = 2;\n',
      'The candidate must be built from the explicit commit, not the dirty live tree.');
    assert.strictEqual(
      readFileSync(sourcePath, 'utf8'),
      'export const a = 3; // dirty live tree\n',
      'Explicit-SHA candidate preparation must leave the dirty live tree unchanged.');
    const manifest = JSON.parse(readFileSync(path.join(fixture.appDir, '.next', 'build-inventory.json'), 'utf8')) as Record<string, string>;
    assert.strictEqual(manifest.source_sha, targetRevision,
      'The sealed manifest must record the exact requested commit SHA.');
    const verify = spawnSync('bash', [
      path.join(process.cwd(), 'scripts', 'lib', 'build-inventory.sh'),
      '--verify', fixture.appDir,
    ], { encoding: 'utf8' });
    assert.strictEqual(verify.status, 0,
      `The runtime freshness guard must verify the explicit revision despite a dirty live tree.
${verify.stderr}`);
    assert.match(verify.stdout ?? '', /"verdict":"VERIFIED"/,
      `The explicit-revision manifest must verify against its commit, not the dirty working tree.
${verify.stdout}`);
  } finally {
    fixture.cleanup();
  }
});

// The rollback leaves the live worktree on the fast-forwarded target, and cc-start
// verifies the rollback receipt against THAT tree's inventory digest. The receipt
// recorded the frozen candidate's digest instead; a live tree with an inventory
// input the candidate copy lacks then read RECEIPT_STALE and cc-start refused
// (exit 78) in a loop -- a 14-minute outage on a client box.
test('An explicit-revision rollback leaves a receipt cc-start accepts for the live tree', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 1, rollbackHealthExitCode: 0, liveNextExists: true });
  const sourcePath = path.join(fixture.appDir, 'src', 'a.ts');
  try {
    writeFileSync(sourcePath, 'export const a = 2;\n');
    let result = spawnSync('git', ['-C', fixture.appDir, 'add', 'src/a.ts'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    result = spawnSync('git', ['-C', fixture.appDir, '-c', 'user.name=Command Center Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'explicit target'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const targetRevision = execSync(`git -C ${fixture.appDir} rev-parse HEAD`).toString().trim();
    // An inventory input in the live tree that the candidate (built from the commit) does not carry.
    writeFileSync(path.join(fixture.appDir, 'src', 'box-local.ts'), 'export const local = 1;\n');
    writeFileSync(path.join(fixture.binDir, 'npm'), `#!/usr/bin/env bash
if [[ "$1" == "ci" ]]; then
  mkdir -p node_modules/better-sqlite3
  printf '%s\\n' '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}' > node_modules/better-sqlite3/package.json
  printf '%s\\n' 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };' > node_modules/better-sqlite3/index.js
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  mkdir -p "$NEXT_DIST_DIR"
  echo "new-build-id" > "$NEXT_DIST_DIR/BUILD_ID"
  echo 0 > "$BUILD_EXIT_FILE"
  exit 0
fi
exit 0
`, { mode: 0o755 });
    writeFileSync(fixture.healthCheckStubPath, `#!/usr/bin/env bash
C="${fixture.baseDir}/.health-call-count"; N=$(( $(cat "$C" 2>/dev/null || echo 0) + 1 )); echo "$N" > "$C"
[ "$N" -eq 1 ] && { echo '{"pass":false}'; exit 1; }
echo '{"pass":true}'; exit 0
`, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture, {}, { revision: targetRevision });
    assert.strictEqual(exitCode, 1, stderr);
    assert.ok(stderr.includes('Rollback verified'), stderr);

    // What cc-start does on a content mismatch: verify the receipt against the LIVE tree.
    const lib = path.join(process.cwd(), 'scripts', 'lib', 'build-inventory.sh');
    const live = spawnSync('bash', [lib, '--digest', fixture.appDir], { encoding: 'utf8' }).stdout.trim();
    assert.ok(live, 'live tree digest');
    const verify = spawnSync('bash', [lib, '--verify-rollback', fixture.appDir, path.join(fixture.appDir, '.next'), live], { encoding: 'utf8' });
    assert.match(verify.stdout ?? '', /"receipt_verdict":"RECEIPT_OK"/,
      `cc-start must accept the rollback for the live tree (exit ${verify.status}).\n${verify.stdout}\n${verify.stderr}`);
  } finally {
    fixture.cleanup();
  }
});

test('RR14: interrupting explicit rollback restores the complete candidate release', async () => {
  const fixture = buildFixture({
    buildExitCode: 0,
    healthExitCode: 1,
    healthJson: '{"green":false,"timestamp":"2026-09-17T00:00:00Z","checks":{}}',
    rollbackHealthExitCode: 0,
    liveNextExists: true,
  });
  try {
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'live\n');
    useCandidateDependencyMarkerNpmStub(fixture);

    // Trigger after atomic-deploy parks the candidate artifact during explicit
    // rollback. The real move completes, then the stub signals the deploy shell.
    const mvStub = `#!/usr/bin/env bash
if [[ "$1" == "${fixture.appDir}/.next" && "$2" == "${fixture.appDir}/.next.candidate."* ]]; then
  "${REAL_MV}" "$@"
  kill -TERM "$PPID"
  exit 0
fi
exec "${REAL_MV}" "$@"
`;
    writeFileSync(path.join(fixture.binDir, 'mv'), mvStub, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture);
    assert.ok(
      exitCode === 130 || exitCode === 143,
      `Interrupted rollback should exit by signal handling (130 or 143), got ${exitCode}.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('Interrupted rollback recovered the candidate artifact'),
      `Signal cleanup must recover the parked candidate artifact.\nstderr:\n${stderr}`,
    );

    const liveBuildId = readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim();
    assert.strictEqual(liveBuildId, 'new-build-id',
      `Interrupted rollback must restore the candidate artifact, got ${liveBuildId}.`);
    assert.strictEqual(
      readFileSync(dependencyMarkerPath(fixture.appDir), 'utf8').trim(),
      'candidate',
      'Interrupted rollback must retain candidate dependencies with the restored candidate artifact.',
    );
  } finally {
    fixture.cleanup();
  }
});


test('RR14: interrupting dependency rollback restores candidate artifact and dependencies together', async () => {
  const fixture = buildFixture({
    buildExitCode: 0,
    healthExitCode: 1,
    healthJson: '{"green":false,"timestamp":"2026-09-17T00:00:00Z","checks":{}}',
    rollbackHealthExitCode: 0,
    liveNextExists: true,
  });
  try {
    writeFileSync(dependencyMarkerPath(fixture.appDir), 'live\n');
    useCandidateDependencyMarkerNpmStub(fixture);

    // Trigger after candidate dependencies are parked during explicit
    // rollback. At this point the prior artifact is installed and the live
    // dependency path is empty; signal cleanup must recover BOTH candidate
    // halves, never leave that mixed state behind.
    const mvStub = `#!/usr/bin/env bash
if [[ "$1" == "${fixture.appDir}/node_modules" && "$2" == "${fixture.appDir}/.node_modules.candidate."* ]]; then
  "${REAL_MV}" "$@"
  kill -TERM "$PPID"
  exit 0
fi
exec "${REAL_MV}" "$@"
`;
    writeFileSync(path.join(fixture.binDir, 'mv'), mvStub, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture);
    assert.ok(
      exitCode === 130 || exitCode === 143,
      `Interrupted dependency rollback should exit by signal handling (130 or 143), got ${exitCode}.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('Interrupted rollback recovered the candidate artifact'),
      `Signal cleanup must restore the candidate artifact.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('Interrupted rollback recovered the candidate dependencies'),
      `Signal cleanup must restore the candidate dependencies.\nstderr:\n${stderr}`,
    );

    const liveBuildId = readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim();
    assert.strictEqual(liveBuildId, 'new-build-id',
      `Interrupted dependency rollback must restore the candidate artifact, got ${liveBuildId}.`);
    assert.strictEqual(
      readFileSync(dependencyMarkerPath(fixture.appDir), 'utf8').trim(),
      'candidate',
      'Interrupted dependency rollback must restore candidate dependencies with the candidate artifact.',
    );
  } finally {
    fixture.cleanup();
  }
});

test('RR14: deploy explicitly reconciles PM2 NEXT_DIST_DIR and an ordinary restart stays correct', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const appName = 'mission-control';
  const { observedValuesPath } = usePersistedNextDistDirPm2Stub(fixture, appName);
  // RELATIVE by contract: next.config.mjs path.join()s distDir onto the project
  // dir, so an absolute value is concatenated and `next start` cannot find the build.
  const expectedNextDir = '.next';
  try {
    const { exitCode, stderr } = runDeploy(fixture, {
      NEXT_DIST_DIR: '/stale/.next.tmp.20260917',
    }, { pm2App: appName });
    assert.strictEqual(exitCode, 0,
      `Expected a green deploy, got ${exitCode}.\nstderr:\n${stderr}`);

    // PM2's real --update-env merge preserves omitted keys. An ordinary restart
    // therefore proves the corrected value was persisted, not merely inherited
    // for this one deploy process.
    spawnSync(path.join(fixture.binDir, 'pm2'), ['restart', appName], {
      env: { ...process.env, PATH: `${fixture.binDir}:${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    });

    const observed = readFileSync(observedValuesPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    assert.deepStrictEqual(observed, [expectedNextDir, expectedNextDir],
      `Deploy restart and ordinary restart must both use ${expectedNextDir}. Got ${JSON.stringify(observed)}.`);

    const launcher = readFileSync(path.join(process.cwd(), 'scripts', 'cc-start.sh'), 'utf8');
    assert.ok(
      launcher.includes('export NEXT_DIST_DIR=".next"'),
      'cc-start.sh must explicitly sanitize NEXT_DIST_DIR before starting Next, so ordinary restarts cannot inherit a stale PM2 value.',
    );
  } finally {
    fixture.cleanup();
  }
});

test('RR14: fallback PM2 npm start puts --update-env before the npm argument separator', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const callsLog = path.join(fixture.baseDir, 'pm2-fallback-calls.log');
  const pm2Stub = `#!/usr/bin/env bash
echo "$@" >> "${callsLog}"
case "$1" in
  jlist) echo '[]' ;;
  list) echo '' ;;
  *) exit 0 ;;
esac
`;
  writeFileSync(path.join(fixture.binDir, 'pm2'), pm2Stub, { mode: 0o755 });
  try {
    const { exitCode, stderr } = runDeploy(fixture, {}, { pm2App: 'fallback-app' });
    assert.strictEqual(exitCode, 0,
      `Expected a green fallback deploy, got ${exitCode}.\nstderr:\n${stderr}`);
    const calls = readFileSync(callsLog, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    assert.ok(
      calls.includes('start npm --name fallback-app --update-env --stop-exit-codes 78 -- start'),
      `--update-env belongs to PM2, before the -- separator. Calls: ${JSON.stringify(calls)}`,
    );
  } finally {
    fixture.cleanup();
  }
});

test('RR14: broken live native module plus failed candidate preparation leaves the live release untouched', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const brokenIndex = path.join(fixture.appDir, 'node_modules', 'better-sqlite3', 'index.js');
  const brokenModuleContents =
    'module.exports = class BrokenNative { constructor() { throw new Error("fixture native failure"); } };\n';
  const liveSource = path.join(fixture.appDir, 'src', 'live-marker.ts');
  const liveBuildId = path.join(fixture.appDir, '.next', 'BUILD_ID');
  const liveDependencyMarker = dependencyMarkerPath(fixture.appDir);
  const observedLiveDependencies = path.join(fixture.baseDir, 'ci-time-live-node_modules.txt');
  const npmCallsLog = path.join(fixture.baseDir, 'failed-candidate-npm-calls.log');
  try {
    writeFileSync(brokenIndex, brokenModuleContents);
    writeFileSync(liveSource, 'export const liveSource = "before";\n');
    writeFileSync(liveBuildId, 'old-build-id');
    writeFileSync(liveDependencyMarker, 'live\n');
    useCandidateDependencyMarkerNpmStub(fixture, {
      ciExitCode: 1,
      observeLiveDependenciesTo: observedLiveDependencies,
      npmCallsLog,
    });
    const { exitCode, stderr } = runDeploy(fixture, {
      CC_TEST_APP_DIR: fixture.appDir,
      CC_TEST_OBSERVE_LIVE_DEPS: observedLiveDependencies,
    });
    assert.strictEqual(exitCode, 2,
      `A failed candidate with a broken live native module must abort before promotion. Exit was ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(
      stderr.includes('the currently installed runtime is degraded'),
      `The degraded-live-runtime diagnostic must appear in stderr.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('The live runtime will NOT be modified in place'),
      `The no-in-place-repair diagnostic must appear in stderr.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('Dependency staging failed (npm ci). Live source, dependencies and artifact untouched.'),
      `A failed candidate preparation must emit the exact live-release-untouched receipt.\nstderr:\n${stderr}`,
    );
    assert.strictEqual(
      readFileSync(observedLiveDependencies, 'utf8').trim(),
      'live',
      'The live dependency marker must still be the live value while candidate preparation fails.',
    );
    assert.strictEqual(readFileSync(brokenIndex, 'utf8'), brokenModuleContents,
      'The live broken native module must remain byte-for-byte unchanged after failed candidate preparation.');
    assert.strictEqual(readFileSync(liveSource, 'utf8'), 'export const liveSource = "before";\n',
      'The live source marker must remain unchanged after failed candidate preparation.');
    assert.strictEqual(readFileSync(liveBuildId, 'utf8'), 'old-build-id',
      'The live BUILD_ID must remain unchanged after failed candidate preparation.');
    assert.strictEqual(readFileSync(liveDependencyMarker, 'utf8').trim(), 'live',
      'The live dependency marker must remain unchanged after failed candidate preparation.');
    const npmCalls = existsSync(npmCallsLog) ? readFileSync(npmCallsLog, 'utf8') : '';
    assert.ok(
      npmCalls.includes('ci --no-audit --no-fund --prefer-offline --ignore-scripts=false'),
      `The candidate npm ci call must be observed so the no-rebuild assertion is meaningful. npm calls:\n${npmCalls}`,
    );
    assert.ok(!npmCalls.includes('rebuild'), `No live-tree npm rebuild may occur. npm calls:\n${npmCalls}`);
  } finally {
    fixture.cleanup();
  }
});

test('RR14: a broken live native module is repaired only by the isolated candidate', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, liveNextExists: true });
  const brokenModuleDir = path.join(fixture.appDir, 'node_modules', 'better-sqlite3');
  const brokenIndex = path.join(brokenModuleDir, 'index.js');
  const brokenModuleContents =
    'module.exports = class BrokenNative { constructor() { throw new Error("fixture native failure"); } };\n';
  const npmCallsLog = path.join(fixture.baseDir, 'npm-calls.log');
  const liveIndexAtCandidateBuild = path.join(fixture.baseDir, 'live-index-at-candidate-build.txt');
  try {
    writeFileSync(brokenIndex, brokenModuleContents);

    const npmStub = `#!/usr/bin/env bash
copy_real_sqlite() {
  rm -rf node_modules/better-sqlite3 node_modules/bindings node_modules/file-uri-to-path
  mkdir -p node_modules/better-sqlite3 node_modules/bindings node_modules/file-uri-to-path
  cp -R "${REAL_BETTER_SQLITE3_DIR}/." node_modules/better-sqlite3/
  cp -R "${REAL_BINDINGS_DIR}/." node_modules/bindings/
  cp -R "${REAL_FILE_URI_TO_PATH_DIR}/." node_modules/file-uri-to-path/
}
printf '%s\n' "$*" >> "${npmCallsLog}"
if [[ "$1" == "ci" ]]; then
  copy_real_sqlite
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  cp "${fixture.appDir}/node_modules/better-sqlite3/index.js" "${liveIndexAtCandidateBuild}"
  if [[ -n "\${NEXT_DIST_DIR:-}" ]]; then
    mkdir -p "$NEXT_DIST_DIR"
    echo "new-build-id" > "$NEXT_DIST_DIR/BUILD_ID"
  fi
  if [[ -n "\${BUILD_EXIT_FILE:-}" ]]; then echo 0 > "$BUILD_EXIT_FILE"; fi
  exit 0
fi
exit 0
`;
    writeFileSync(path.join(fixture.binDir, 'npm'), npmStub, { mode: 0o755 });

    const { exitCode, stderr } = runDeploy(fixture);
    assert.strictEqual(exitCode, 0,
      `A candidate with a real better_sqlite3 package must deploy successfully even when the live module is broken. Exit was ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(
      stderr.includes('the currently installed runtime is degraded'),
      `The degraded-live-runtime diagnostic must appear in stderr.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('The live runtime will NOT be modified in place'),
      `The no-in-place-repair diagnostic must appear in stderr.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('Do NOT run npm rebuild against the live tree'),
      `The gate must never advise an in-place live-tree repair.\nstderr:\n${stderr}`,
    );
    assert.ok(
      !stderr.includes('Phase 1 pre-flight passed'),
      `A failed live native gate must not be reported as pre-flight passed.\nstderr:\n${stderr}`,
    );
    assert.ok(
      !readFileSync(npmCallsLog, 'utf8').includes('rebuild'),
      `npm rebuild must not be invoked. npm calls:\n${readFileSync(npmCallsLog, 'utf8')}`,
    );
    assert.strictEqual(
      readFileSync(liveIndexAtCandidateBuild, 'utf8'),
      brokenModuleContents,
      'The live broken native module must remain untouched while the candidate is prepared and built.',
    );
  } finally {
    fixture.cleanup();
  }
});

// ─── Spec Verify (e): disk gate ─────────────────────────────────────────────

/**
 * Disk is below DISK_MIN_GB (5 GB) even after cleanup.
 * Script must exit 2 with a loud pre-flight abort.
 */
test('Spec Verify (e): disk below threshold after cleanup → exit 2, pre-flight abort', async () => {
  const fixture = buildFixture({ freeDiskGb: 1, liveNextExists: true });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    assert.strictEqual(exitCode, 2,
      `Expected exit 2 (disk pre-flight abort) but got exit ${exitCode}`);

    assert.ok(
      stderr.includes('disk') || stderr.includes('Disk') || stderr.includes('PRE-FLIGHT'),
      `Pre-flight abort receipt must mention disk in output.\nstderr:\n${stderr}`,
    );
  } finally {
    fixture.cleanup();
  }
});

// ─── Spec Verify (f): mtime same-second edge case ───────────────────────────

/**
 * Mtime false-fail regression: BUILD_ID mtime exactly equal to BUILD_START_TS.
 *
 * On fast machines (M-series Mac, any SSD) the npm stub writes BUILD_ID in
 * << 1 ms; date +%s has 1-second resolution, so BUILD_ID_MTIME == BUILD_START_TS
 * virtually always in CI / fixture runs.  The old <= guard rejected this as a
 * "stale artefact" and exited 2.  After the fix (< instead of <=) the same-second
 * case must be accepted and the deploy must complete with exit 0.
 *
 * This test pins the scenario explicitly: good build + health green → exit 0.
 * The mtime equality is guaranteed by the fixture harness running in << 1 second
 * with a no-op sleep stub.
 */
test('Spec Verify (f): good build + BUILD_ID mtime equal to BUILD_START_TS (same second) → exit 0, not stale-artefact exit 2', async () => {
  const healthJson = '{"green":true,"timestamp":"2026-06-10T00:00:00Z","checks":{"http":true}}';
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0, healthJson, liveNextExists: true });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    assert.strictEqual(exitCode, 0,
      `Expected exit 0 (success) even when BUILD_ID mtime == BUILD_START_TS (same second). ` +
      `The <= mtime guard must have been changed to <.\n` +
      `Got exit ${exitCode}.\nstderr:\n${stderr}`);

    // Success receipt must appear (not a stale-artefact abort)
    assert.ok(
      !stderr.includes('stale artefact') && !stderr.includes('predates the build'),
      `Must not report stale artefact for a fresh build written in the same second.\nstderr:\n${stderr}`,
    );
    assert.ok(
      stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `Success receipt must appear for same-second mtime build.\nstderr:\n${stderr}`,
    );
  } finally {
    fixture.cleanup();
  }
});

// ─── Spec Verify (g): NEXT_DIST_DIR bypass + npm non-zero → .next intact ────

/**
 * Data-loss regression: NEXT_DIST_DIR bypass path + npm exits non-zero.
 *
 * Scenario: the installed Next.js version ignores NEXT_DIST_DIR so the build
 * goes to APP_DIR/.next.  The mtime guard passes (fresh BUILD_ID), so the script
 * moves APP_DIR/.next into BUILD_TMP.  npm then exits non-zero (e.g. TypeScript
 * error after webpack wrote .next/BUILD_ID).  Without the fix, the script would
 * rm -rf BUILD_TMP and exit 2 — leaving APP_DIR/.next MISSING and breaking the
 * live server while reporting "old build untouched".
 *
 * After the fix: if BUILD_TMP exists, APP_DIR/.next is absent, and ROLLBACK_EXISTS=1,
 * the script restores APP_DIR/.next from .next.rollback before deleting BUILD_TMP.
 * Exit 2 is still returned (correct: no swap happened), but the live .next is
 * present and intact as the spec requires.
 *
 * The fixture simulates this by:
 *   - Setting buildExitCode = 1 (npm fails)
 *   - Writing a fresh BUILD_ID directly to APP_DIR/.next (simulating NEXT_DIST_DIR
 *     being ignored — build went to .next, not to NEXT_DIST_DIR/BUILD_TMP)
 *     and deleting APP_DIR/.next AFTER the move, which the npm stub handles by
 *     not writing to NEXT_DIST_DIR at all.
 *
 * NOTE: the exact NEXT_DIST_DIR-ignored path in atomic-deploy.sh requires that
 * APP_DIR/.next/BUILD_ID exists AND BUILD_ID is absent from BUILD_TMP at the
 * detection point.  The npm stub achieves this by writing nothing to NEXT_DIST_DIR
 * and exiting 1.  To trigger the fallback detection, we pre-write a fresh BUILD_ID
 * to APP_DIR/.next in the fixture setup so the fallback branch is entered.
 */
test('Spec Verify (g): NEXT_DIST_DIR bypass + npm exits non-zero → exit 2, APP_DIR/.next still present (old build untouched)', async () => {
  // Build a fixture where npm writes nothing to NEXT_DIST_DIR and exits 1
  const baseDir = makeTmpDir();
  const appDir = path.join(baseDir, 'app');
  const binDir = path.join(baseDir, 'bin');
  const stubsDir = path.join(baseDir, 'stubs');
  mkdirSync(appDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stubsDir, { recursive: true });

  // Fake DB
  writeFixtureDb(path.join(appDir, 'mission-control.db'));
  mkdirSync(path.join(appDir, 'src'), { recursive: true });
  writeFileSync(path.join(appDir, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(appDir, 'package.json'), '{"name":"fixture","version":"1.0.0","build":"next build"}\n');
  writeFileSync(path.join(appDir, 'package-lock.json'), '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{}}\n');
  initializeFixtureGit(appDir);
  const createSqliteStub = (dir: string) => {
    mkdirSync(path.join(dir, 'node_modules', 'better-sqlite3'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules', 'better-sqlite3', 'package.json'), '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}\n');
    writeFileSync(path.join(dir, 'node_modules', 'better-sqlite3', 'index.js'), 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };\n');
  };
  createSqliteStub(appDir);

  // Existing live .next with a BUILD_ID that will be "fresh" (mtime guard passes
  // because we touch it just before the script runs — the fixture harness runs
  // in << 1 second of real time, so the timestamp will be >= BUILD_START_TS).
  mkdirSync(path.join(appDir, '.next'), { recursive: true });
  writeFileSync(path.join(appDir, '.next', 'BUILD_ID'), 'old-build-id');

  // npm stub: ignores NEXT_DIST_DIR, writes nothing there, exits 1.
  // It also writes BUILD_ID to APP_DIR/.next to simulate the NEXT_DIST_DIR-ignored path,
  // and writes exit code 1 to BUILD_EXIT_FILE.
  const npmStub = `#!/usr/bin/env bash
if [[ "$1" == "ci" ]]; then
  mkdir -p node_modules/better-sqlite3
  printf '%s\n' '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}' > node_modules/better-sqlite3/package.json
  printf '%s\n' 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };' > node_modules/better-sqlite3/index.js
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  # Simulate Next.js ignoring NEXT_DIST_DIR — write fresh BUILD_ID to APP_DIR/.next
  # (it was already there; just touch it so mtime == now, making the guard pass)
  touch "${path.join(appDir, '.next', 'BUILD_ID')}" 2>/dev/null || true
  # Write failure exit code
  if [[ -n "\${BUILD_EXIT_FILE:-}" ]]; then
    echo "1" > "$BUILD_EXIT_FILE"
  fi
  exit 1
fi
exit 0
`;
  writeFileSync(path.join(binDir, 'npm'), npmStub, { mode: 0o755 });

  // Standard stubs
  const pm2Stub = `#!/usr/bin/env bash
case "$1" in
  jlist) echo '[]' ;;
  list)  echo 'mission-control' ;;
  restart|reload|start|delete|stop) exit 0 ;;
  *) exit 0 ;;
esac
`;
  writeFileSync(path.join(binDir, 'pm2'), pm2Stub, { mode: 0o755 });
  writeFileSync(path.join(binDir, 'sqlite3'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const freeKb = 10 * 1024 * 1024;
  writeFileSync(path.join(binDir, 'df'), `#!/usr/bin/env bash\necho "Filesystem     1K-blocks    Used  Available Use% Mounted on"\necho "/dev/sda1       20971520 1000000  ${freeKb}  10% /"\n`, { mode: 0o755 });
  writeFileSync(path.join(binDir, 'curl'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  // python3 stub: bash-based, NOT `#!/usr/bin/env python3` (which recurses via
  // binDir-first PATH → 60s hang). Drain stdin, print nothing, exit 0.
  writeFileSync(path.join(binDir, 'python3'), '#!/usr/bin/env bash\ncat >/dev/null 2>&1 || true\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(binDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  // Health check stub (should never be called in this path — build fails before swap)
  const healthStubPath = path.join(stubsDir, 'cc-health-check.sh');
  writeFileSync(healthStubPath, '#!/usr/bin/env bash\necho \'{"green":true}\'\nexit 0\n', { mode: 0o755 });

  const deployScript = path.join(process.cwd(), 'scripts', 'atomic-deploy.sh');

  let exitCode: number;
  let stderr: string;
  try {
    const result = spawnSync(
      (() => {
        try { return execSync('/opt/homebrew/bin/bash --version >/dev/null 2>&1 && printf %s /opt/homebrew/bin/bash || command -v bash').toString().trim(); } catch { return '/opt/homebrew/bin/bash'; }
      })(),
      [deployScript,
        '--app-dir', appDir,
        '--pm2-app', 'mission-control',
        '--port', '4000',
        '--disk-min-gb', '5',
        '--health-retries', '2',
        '--health-retry-wait', '0',
      ],
      {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          HOME: baseDir,
          CC_HEALTH_CHECK_PATH: healthStubPath,
          CC_POST_SWITCH_WAIT: '0',
        },
        cwd: appDir,
        timeout: 60_000,
        encoding: 'utf8',
      },
    );
    exitCode = result.status ?? 1;
    stderr = result.stderr ?? '';
  } finally {
    // cleanup happens after assertions below
  }

  try {
    // Must exit 2 (pre-flight/build abort — no swap occurred)
    assert.strictEqual(exitCode, 2,
      `Expected exit 2 (build failed, no swap) but got exit ${exitCode}.\nstderr:\n${stderr}`);

    // APP_DIR/.next must still exist — the data-loss bug would leave it missing
    assert.ok(
      existsSync(path.join(appDir, '.next')),
      'APP_DIR/.next must still exist after exit 2 (spec: old build untouched). ' +
      'Data-loss bug: .next was moved into BUILD_TMP and then BUILD_TMP was deleted.',
    );

    // The BUILD_ID content must be intact (old build or rollback restore)
    const buildIdPath = path.join(appDir, '.next', 'BUILD_ID');
    assert.ok(existsSync(buildIdPath), 'APP_DIR/.next/BUILD_ID must exist after exit 2');

    // ATOMIC DEPLOY SUCCESS must never appear
    assert.ok(
      !stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `ATOMIC DEPLOY SUCCESS must not appear when build failed.\nstderr:\n${stderr}`,
    );
  } finally {
    try { rmSync(baseDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ─── Static / structural tests (fast, no fixture execution) ─────────────────

/**
 * Smoke: verify qc-cc.sh B.2 static checks pass on the committed atomic-deploy.sh.
 * This is the "duck-e2e" gate: if the static checks in qc-cc.sh fail,
 * something about the script's structure regressed.
 */
test('B.2 static QC: qc-cc.sh section 10 checks all pass on atomic-deploy.sh', () => {
  const deployScriptPath = path.join(process.cwd(), 'scripts', 'atomic-deploy.sh');
  assert.ok(existsSync(deployScriptPath), 'atomic-deploy.sh must exist');

  const src = readFileSync(deployScriptPath, 'utf8');

  // 10.1 — no placeholder stub
  assert.ok(
    !src.includes('implementation pending'),
    '10.1: atomic-deploy.sh must not contain "implementation pending"',
  );

  // 10.2 — disk gate present
  assert.ok(src.includes('DISK_MIN_GB'), '10.2: must reference DISK_MIN_GB');

  // 10.3 — DB backup via SQLite's ONLINE backup API (finding 35). A WAL
  // checkpoint on a live DB reports BUSY as a result row, so checkpoint-then-cp
  // could miss committed rows still in -wal; the snapshot must fail closed.
  assert.ok(src.includes("<<'PYBACKUP'"), '10.3: must snapshot the DB with SQLite\'s online backup');
  assert.ok(src.includes('source.backup(dest)'), '10.3: must call Connection.backup()');
  assert.ok(src.includes('DB_BACKUP_RC'), '10.3: a failed snapshot must abort the deploy');

  // 10.4 — rollback snapshot
  assert.ok(src.includes('next.rollback'), '10.4: must create .next.rollback snapshot');

  // 10.5 — kills non-canonical pm2 apps
  assert.ok(
    src.includes('NON_CANONICAL') || src.includes('non-canonical'),
    '10.5: must kill non-canonical pm2 apps',
  );

  // 10.6 — temp dir build
  assert.ok(
    src.includes('BUILD_TMP') || src.includes('NEXT_DIST_DIR'),
    '10.6: must build to a temp dir',
  );

  // 10.7 — atomic swap via mv
  assert.ok(
    src.includes('Atomic swap') || /mv.*\.next/.test(src),
    '10.7: must perform atomic swap via mv',
  );

  // 10.8 — restart before health check
  assert.ok(
    src.includes('pm2 restart') || src.includes('pm2 reload'),
    '10.8: must restart pm2 before health check',
  );

  // 10.9 — calls cc-health-check.sh and captures JSON
  assert.ok(src.includes('cc-health-check.sh'), '10.9: must call cc-health-check.sh');
  assert.ok(src.includes('HEALTH_JSON'), '10.9: must capture health check JSON');

  // 10.10 — exit-1 health check triggers rollback
  assert.ok(
    src.includes('ROLLBACK') || src.includes('rollback'),
    '10.10: must have rollback path',
  );
  const hasRollbackOnExit1 =
    /HEALTH_EXIT.*eq.*1|1.*rollback|rollback.*exit.*1/i.test(src) ||
    (src.includes('HEALTH_EXIT') && src.includes('ROLLBACK'));
  assert.ok(hasRollbackOnExit1, '10.10: exit-1 health check must trigger rollback');

  // 10.11 — rollback restores .next.rollback + restarts
  assert.ok(
    src.includes('ROLLBACK_DIR') || src.includes('next.rollback'),
    '10.11: rollback must restore from .next.rollback',
  );

  // 10.12 — rollback itself health-checked
  assert.ok(
    src.includes('ROLLBACK_HEALTH') || /rollback.*health/i.test(src),
    '10.12: rollback health check must be re-run after restore',
  );

  // 10.13 — receipts include health JSON
  assert.ok(
    (src.match(/HEALTH_JSON/g) || []).length >= 2,
    '10.13: health JSON must be referenced in at least two receipt paths',
  );

  // 10.14 — exit-3 retries, never rolls back
  assert.ok(
    src.includes('HEALTH_RETRIES') || /exit.*3|UNKNOWN/i.test(src),
    '10.14: must retry on exit-3 and never rollback',
  );
  // Confirm there is no rollback code in the exit-3 verdict block.
  // Use lastIndexOf to find the ACTUAL exit-3 verdict statement in Phase 5,
  // not the first occurrence in the header comment (~line 35).
  const exit3LastIndex = src.lastIndexOf('exit 3');
  assert.ok(exit3LastIndex !== -1, '10.14: script must exit 3 for UNKNOWN state');
  // Verify the 600-char context around the actual exit-3 verdict statement
  // does not contain rollback restore code (cp -r ... ROLLBACK_DIR).
  const contextAroundActualExit3 = src.slice(Math.max(0, exit3LastIndex - 600), exit3LastIndex + 20);
  const hasRollbackCommandNearExit3 =
    /cp -r .*(ROLLBACK_DIR|\.next\.rollback)/.test(contextAroundActualExit3);
  assert.ok(
    !hasRollbackCommandNearExit3,
    '10.14: rollback cp command must NOT appear near the exit-3 verdict statement',
  );
});

/**
 * Structural: verify the scripts/atomic-deploy.sh exit-code contract is documented.
 * Exit codes 0, 1, 2, 3 must all appear as documented exit points.
 */
test('B.2 structural: all four exit codes (0/1/2/3) present in atomic-deploy.sh', () => {
  const src = readFileSync(
    path.join(process.cwd(), 'scripts', 'atomic-deploy.sh'),
    'utf8',
  );
  assert.ok(/exit 0/.test(src), 'exit 0 (success) must be present');
  assert.ok(/exit 1/.test(src), 'exit 1 (rollback / failure) must be present');
  assert.ok(/exit 2/.test(src), 'exit 2 (pre-flight abort) must be present');
  assert.ok(/exit 3/.test(src), 'exit 3 (UNKNOWN) must be present');
});

/**
 * Structural: atomic-deploy.sh must never call cc-health-check.sh with
 * --allow-default (that flag is forbidden in post-deploy gates per B.1 spec).
 */
test('B.2 structural: atomic-deploy.sh never passes --allow-default to health check', () => {
  const src = readFileSync(
    path.join(process.cwd(), 'scripts', 'atomic-deploy.sh'),
    'utf8',
  );
  assert.ok(
    !src.includes('--allow-default'),
    'atomic-deploy.sh must never pass --allow-default to cc-health-check.sh',
  );
});

/**
 * Structural: the disk-cleanup function handles the standard cleanup targets
 * documented in the B.4 pre-flight: old DB backups, npm cache, log rotation.
 */
test('B.2 structural: disk cleanup handles expected targets', () => {
  const src = readFileSync(
    path.join(process.cwd(), 'scripts', 'atomic-deploy.sh'),
    'utf8',
  );
  assert.ok(src.includes('npm cache'), 'disk cleanup must purge npm cache');
  assert.ok(
    src.includes('.db.backup') || src.includes('db.backup'),
    'disk cleanup must remove old DB backups',
  );
  assert.ok(
    src.includes('.pm2/logs') || src.includes('pm2.*log'),
    'disk cleanup must rotate pm2 logs',
  );
});

/**
 * Structural: rollback path must re-run health check and include the result
 * in the receipt (both deploy-fail health JSON and rollback health JSON).
 */
test('B.2 structural: rollback receipt references both deploy and rollback health JSON', () => {
  const src = readFileSync(
    path.join(process.cwd(), 'scripts', 'atomic-deploy.sh'),
    'utf8',
  );
  assert.ok(
    src.includes('FAILED_HEALTH_JSON') || src.includes('deploy_health_json') ||
    (src.includes('HEALTH_JSON') && src.includes('ROLLBACK_HEALTH_JSON')),
    'rollback receipt must include both deploy and rollback health JSON',
  );
  assert.ok(
    src.includes('ROLLBACK_HEALTH_JSON') || src.includes('rollback_health_json'),
    'rollback receipt must include rollback health JSON',
  );
});

/**
 * Structural: verify the B.2 QC gates in qc-cc.sh reference the fixture test file.
 */
test('B.2 structural: qc-cc.sh references b2-atomic-deploy.test.ts', () => {
  const qcSrc = readFileSync(
    path.join(process.cwd(), 'scripts', 'qc-cc.sh'),
    'utf8',
  );
  assert.ok(
    qcSrc.includes('b2-atomic-deploy.test.ts'),
    'qc-cc.sh must include a check for b2-atomic-deploy.test.ts',
  );
  assert.ok(
    qcSrc.includes('cc-health-check.sh') && qcSrc.includes('atomic-deploy.sh'),
    'qc-cc.sh B.2 section must check both scripts',
  );
});

/**
 * Structural: mtime guard is implemented — rejects stale BUILD_ID.
 * Verifies BUILD_START_TS is captured before the build, BUILD_ID mtime is
 * compared against it, and stale artefacts are rejected.
 */
test('B.2 structural: mtime guard present — rejects stale BUILD_ID (BUILD_START_TS + mtime comparison)', () => {
  const src = readFileSync(
    path.join(process.cwd(), 'scripts', 'atomic-deploy.sh'),
    'utf8',
  );
  // Must capture build start timestamp
  assert.ok(
    src.includes('BUILD_START_TS'),
    'mtime guard must define BUILD_START_TS before npm run build',
  );
  // Must capture BUILD_ID mtime for comparison
  assert.ok(
    src.includes('BUILD_ID_MTIME') || src.includes('NEXT_BUILD_ID_MTIME'),
    'mtime guard must capture BUILD_ID mtime for comparison',
  );
  // Comparison must use < BUILD_START_TS (strictly less than) to reject stale artefacts.
  // Using <= would reject a fresh build whose BUILD_ID mtime equals BUILD_START_TS
  // (same wall-clock second) — a spurious false-fail on fast machines like M-series Macs.
  assert.ok(
    /BUILD_ID_MTIME\s*<\s*BUILD_START_TS|NEXT_BUILD_ID_MTIME\s*<\s*BUILD_START_TS/.test(src),
    'mtime guard must reject BUILD_ID with mtime < BUILD_START_TS (strictly less than, not <=)',
  );
});

/**
 * Structural: CC_HEALTH_CHECK_PATH env override is present in atomic-deploy.sh.
 * This is the wiring mechanism for fixture harnesses.
 */
test('B.2 structural: CC_HEALTH_CHECK_PATH env override supported for fixture harnesses', () => {
  const src = readFileSync(
    path.join(process.cwd(), 'scripts', 'atomic-deploy.sh'),
    'utf8',
  );
  assert.ok(
    src.includes('CC_HEALTH_CHECK_PATH') || src.includes('HEALTH_CHECK_PATH_OVERRIDE'),
    'atomic-deploy.sh must support CC_HEALTH_CHECK_PATH env override for fixture harnesses',
  );
});

// ─── P1 integration: fixtures with APP_DIR under /data ───────────────────────
//
// These fixtures run atomic-deploy.sh with APP_DIR under a /data-like path to
// prove that P1 fix (exact-mount-only guard in resolveCheckPath) does not cause
// disk FAIL for valid app dirs under /data.
//
// IMPORTANT: the disk check in atomic-deploy.sh uses the shell `df` command
// (not the TypeScript diskReader), so the P1 fix in deep-checks.ts affects the
// TypeScript health endpoint.  The shell-level disk gate in atomic-deploy.sh
// is independent and already correct (uses df on $DISK_PATH or $APP_DIR).
//
// What these tests prove:
//   (a) A broken build (npm exits 1) with APP_DIR under /data → exit 2 (pre-flight
//       abort), never exit 1 (rollback). The P1 context means no disk false-fail
//       can masquerade as a rollback trigger.
//   (b) A good deploy (build ok, health green) with APP_DIR under /data → exit 0,
//       new BUILD_ID installed. Proves the full happy path works for VPS paths.

/**
 * Builds a fixture with APP_DIR placed under a /data-like subdirectory
 * inside the OS tmpdir (e.g. /tmp/b2-test-XXXXX/data/mission-control).
 * This simulates a VPS app dir at /data/mission-control without requiring
 * root access to the real /data mount.
 */
function buildDataPathFixture(cfg: FixtureConfig = {}): Fixture {
  const base = buildFixture(cfg);
  // Rename appDir to a /data-like subpath within baseDir:
  //   baseDir/data/mission-control  (simulates /data/mission-control)
  const dataSubDir = path.join(base.baseDir, 'data', 'mission-control');
  mkdirSync(dataSubDir, { recursive: true });

  // Migrate contents from base.appDir to dataSubDir
  const oldAppDir = base.appDir;
  try {
    spawnSync('cp', ['-r', oldAppDir + '/.', dataSubDir + '/'], { stdio: 'ignore' });
  } catch {
    // If cp fails, write minimal files manually
    writeFixtureDb(path.join(dataSubDir, 'mission-control.db'));
    if (cfg.liveNextExists !== false) {
      mkdirSync(path.join(dataSubDir, '.next'), { recursive: true });
      writeFileSync(path.join(dataSubDir, '.next', 'BUILD_ID'), 'old-build-id');
    }
  }

  // Patch the npm stub in binDir to write to NEXT_DIST_DIR under the new path
  const buildExitCode = cfg.buildExitCode ?? 0;
  const npmStub = `#!/usr/bin/env bash
if [[ "$1" == "ci" ]]; then
  mkdir -p node_modules/better-sqlite3
  printf '%s\n' '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}' > node_modules/better-sqlite3/package.json
  printf '%s\n' 'module.exports = class FakeDatabase { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };' > node_modules/better-sqlite3/index.js
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  if [[ "${buildExitCode}" -eq 0 && -n "\${NEXT_DIST_DIR:-}" ]]; then
    mkdir -p "$NEXT_DIST_DIR"
    echo "new-build-id" > "$NEXT_DIST_DIR/BUILD_ID"
  fi
  if [[ -n "\${BUILD_EXIT_FILE:-}" ]]; then
    echo "${buildExitCode}" > "$BUILD_EXIT_FILE"
  fi
  exit ${buildExitCode}
fi
exit 0
`;
  writeFileSync(path.join(base.binDir, 'npm'), npmStub, { mode: 0o755 });

  return {
    ...base,
    appDir: dataSubDir,
  };
}

test('P1 integration (a): broken build + APP_DIR under /data-like path → exit 2, old build untouched', async () => {
  const fixture = buildDataPathFixture({ buildExitCode: 1, liveNextExists: true });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    // Must exit 2 (pre-flight abort on build failure) — not exit 1 (rollback)
    assert.strictEqual(exitCode, 2,
      `P1 integration: expected exit 2 (build failure) with APP_DIR under /data-like path, ` +
      `got exit ${exitCode}.\nstderr:\n${stderr}`);

    // Old BUILD_ID must be intact
    const buildIdPath = path.join(fixture.appDir, '.next', 'BUILD_ID');
    assert.ok(existsSync(buildIdPath), '.next/BUILD_ID must still exist after build failure');
    const buildId = readFileSync(buildIdPath, 'utf8').trim();
    assert.strictEqual(buildId, 'old-build-id',
      `Old BUILD_ID must be preserved after build failure with /data-like APP_DIR`);

    // No success receipt
    assert.ok(
      !stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `ATOMIC DEPLOY SUCCESS must not appear when build failed (APP_DIR under /data-like path)`
    );
  } finally {
    fixture.cleanup();
  }
});

// ─── Phase 1d port-aware zombie selection (scripts/lib/pm2-port-zombies.py) ──
//
// Regression guards for the port-blind kill defect: the old Phase 1d matched
// NAME KEYWORDS ('mission-control'/'command-center'/'blackceo') and deleted
// two RUNNING demo apps (blackceo-cc-demo-* on :4600/:4601) while leaving the
// actual :4000 holder (cc-prod — no keyword) alive, after which Phase 4
// started a duplicate that fought it for the port.
//
// The selector is exercised two ways:
//   1. Directly (real python3, fixture jlist JSON on stdin) — precise unit
//      coverage of the selection rule.
//   2. Through atomic-deploy.sh end-to-end with a pm2 stub that logs every
//      call — proves the deploy never issues `pm2 delete`/`pm2 stop` for an
//      app on another port.

const ZOMBIE_SELECTOR = path.join(process.cwd(), 'scripts', 'lib', 'pm2-port-zombies.py');
// Resolve the REAL python3 before any fixture binDir is prepended to PATH.
// spawnSync with an argument array — no shell interpolation.
const REAL_PYTHON3 = (() => {
  const probe = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  const p = (probe.stdout ?? '').trim();
  return p || 'python3';
})();

/** Mirror of the live operator box that surfaced the defect:
 *  cc-prod serving :4000, two demo apps serving :4600/:4601. */
function liveBoxJlist(): object[] {
  return [
    {
      name: 'cc-prod', pid: 99990001,
      pm2_env: { name: 'cc-prod', status: 'online', args: ['scripts/cc-start.sh', '--port', '4000'], env: { CC_PORT: '4000' } },
    },
    {
      name: 'blackceo-cc-demo-interview', pid: 99990002,
      pm2_env: { name: 'blackceo-cc-demo-interview', status: 'online', args: ['scripts/cc-start.sh', '--port', '4600'], env: { CC_PORT: '4600' } },
    },
    {
      name: 'blackceo-cc-demo-dashboard', pid: 99990003,
      pm2_env: { name: 'blackceo-cc-demo-dashboard', status: 'online', args: ['scripts/cc-start.sh', '--port', '4601'], env: { CC_PORT: '4601' } },
    },
  ];
}

function runSelector(
  jlist: unknown,
  argv: string[],
  env: Record<string, string> = {},
): string[] {
  const res = spawnSync(REAL_PYTHON3, ['-s', ZOMBIE_SELECTOR, ...argv], {
    input: typeof jlist === 'string' ? jlist : JSON.stringify(jlist),
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.strictEqual(res.status, 0,
    `selector must exit 0, got ${res.status}.\nstderr:\n${res.stderr}`);
  return (res.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
}

test('1d selector: demo apps on other ports are NEVER selected (canonical=cc-prod, port 4000)', () => {
  const selected = runSelector(liveBoxJlist(), ['cc-prod', '4000'], { CC_ZOMBIE_PS_TABLE: '' });
  assert.deepStrictEqual(selected, [],
    'No app fights for :4000 besides the canonical — selection must be empty. ' +
    'The old keyword match selected both blackceo-cc-demo-* apps here (production-breaking).');
});

test('1d selector: with a wrong canonical name, the actual :4000 holder is selected — and the demos still are NOT', () => {
  const selected = runSelector(liveBoxJlist(), ['blackceo-command-center', '4000'], { CC_ZOMBIE_PS_TABLE: '' });
  assert.deepStrictEqual(selected, ['cc-prod'],
    'cc-prod declares :4000 and is not canonical → selected (it would fight the canonical for the port). ' +
    'The demo apps declare :4600/:4601 and must never be selected. ' +
    'The old keyword match produced the exact inverse: demos killed, cc-prod left to fight.');
});

test('1d selector: start args beat a stale pm2 env CC_PORT (env-bleed cannot mark an app a port-fighter)', () => {
  const jlist = [{
    name: 'blackceo-cc-demo-interview', pid: 99990002,
    // Started with --port 4600, but a stale CC_PORT=4000 leaked into its pm2 env snapshot.
    pm2_env: { name: 'blackceo-cc-demo-interview', status: 'online', args: ['scripts/cc-start.sh', '--port', '4600'], env: { CC_PORT: '4000' } },
  }];
  const selected = runSelector(jlist, ['cc-prod', '4000'], { CC_ZOMBIE_PS_TABLE: '' });
  assert.deepStrictEqual(selected, [],
    'args --port 4600 is authoritative; the stale env CC_PORT=4000 must not get the app killed');
});

test('1d selector: a stopped zombie DECLARED on the canonical port is selected (it would grab the port on autorestart)', () => {
  const jlist = [
    ...liveBoxJlist(),
    { name: 'mission-control', pid: 0, pm2_env: { name: 'mission-control', status: 'stopped', args: ['scripts/cc-start.sh', '--port', '4000'], env: {} } },
  ];
  const selected = runSelector(jlist, ['cc-prod', '4000'], { CC_ZOMBIE_PS_TABLE: '' });
  assert.deepStrictEqual(selected, ['mission-control']);
});

test('1d selector: an app whose PID is LISTENing on the port is selected even with no declared port', () => {
  const jlist = [{ name: 'rogue-cc', pid: 99990042, pm2_env: { name: 'rogue-cc', status: 'online', args: [], env: {} } }];
  const selected = runSelector(jlist, ['cc-prod', '4000', '99990042'], { CC_ZOMBIE_PS_TABLE: '' });
  assert.deepStrictEqual(selected, ['rogue-cc'],
    'listener PID equals the pm2 pid → the app holds the port and must be selected');
});

test('1d selector: a listener PID that is a DESCENDANT of the pm2 pid marks the app a port-holder', () => {
  const jlist = [{ name: 'rogue-cc', pid: 99990050, pm2_env: { name: 'rogue-cc', status: 'online', args: [], env: {} } }];
  // ps table: listener 99990052 ← 99990051 ← pm2 app pid 99990050
  const psTable = '99990052 99990051\n99990051 99990050\n99990050 1\n';
  const selected = runSelector(jlist, ['cc-prod', '4000', '99990052'], { CC_ZOMBIE_PS_TABLE: psTable });
  assert.deepStrictEqual(selected, ['rogue-cc']);
});

test('1d selector: the canonical app is never selected, even when it holds the port', () => {
  const selected = runSelector(liveBoxJlist(), ['cc-prod', '4000', '99990001'], { CC_ZOMBIE_PS_TABLE: '' });
  assert.deepStrictEqual(selected, [],
    'canonical holding its own port is the healthy state — never a kill target');
});

test('1d selector: unparseable pm2 jlist selects NOTHING (fail-safe, exit 0)', () => {
  const selected = runSelector('this is not json', ['cc-prod', '4000'], { CC_ZOMBIE_PS_TABLE: '' });
  assert.deepStrictEqual(selected, [], 'garbage input must never cause a blind kill');
});

test('--resolve-name: returns the live app declaring the port (update.sh live-derive path)', () => {
  const resolved = runSelector(liveBoxJlist(), ['--resolve-name', '4000', 'blackceo-command-center']);
  assert.deepStrictEqual(resolved, ['cc-prod'],
    'update.sh must target the app the box ACTUALLY runs on :4000, not the assumed fleet name');
});

test('--resolve-name: falls back to the default when no app declares the port', () => {
  const resolved = runSelector(liveBoxJlist(), ['--resolve-name', '4700', 'blackceo-command-center']);
  assert.deepStrictEqual(resolved, ['blackceo-command-center']);
});

test('--resolve-name: an online app wins over a stopped app declaring the same port', () => {
  const jlist = [
    { name: 'cc-old', pid: 0, pm2_env: { name: 'cc-old', status: 'stopped', args: ['scripts/cc-start.sh', '--port', '4000'], env: {} } },
    { name: 'cc-prod', pid: 99990001, pm2_env: { name: 'cc-prod', status: 'online', args: ['scripts/cc-start.sh', '--port', '4000'], env: {} } },
  ];
  const resolved = runSelector(jlist, ['--resolve-name', '4000', 'fallback']);
  assert.deepStrictEqual(resolved, ['cc-prod']);
});

// ─── Phase 1d end-to-end: deploy must never kill apps on other ports ────────

/**
 * Fixture variant for port-fight scenarios: pm2 stub serves a fixture jlist,
 * logs every pm2 invocation, and python3 execs the REAL interpreter (the
 * selector needs it; the base fixture's drain-stub would neuter Phase 1d).
 * lsof is stubbed to report no listeners so selection is driven purely by the
 * declared ports in the fixture jlist (hermetic — no real sockets involved).
 */
function buildPortFightFixture(jlist: object[]): Fixture & { pm2CallsLog: string } {
  const base = buildFixture({ buildExitCode: 0, healthExitCode: 0 });
  const jlistPath = path.join(base.baseDir, 'pm2-jlist.json');
  writeFileSync(jlistPath, JSON.stringify(jlist));
  const listPath = path.join(base.baseDir, 'pm2-list.txt');
  writeFileSync(listPath,
    jlist.map((a) => (a as { name?: string }).name ?? '').filter(Boolean).join('\n') + '\n');
  const pm2CallsLog = path.join(base.baseDir, 'pm2-calls.log');
  const pm2Stub = `#!/usr/bin/env bash
# Stub pm2 for Phase 1d port-fight fixtures — serves fixture jlist, logs calls
echo "$@" >> "${pm2CallsLog}"
case "$1" in
  jlist) cat "${jlistPath}" ;;
  list)  cat "${listPath}" ;;
  *) exit 0 ;;
esac
`;
  writeFileSync(path.join(base.binDir, 'pm2'), pm2Stub, { mode: 0o755 });
  // Real python3 via ABSOLUTE path (never `env python3`, which would re-resolve
  // to this stub through binDir-first PATH → infinite recursion, see the base
  // fixture's drain-stub comment).
  writeFileSync(path.join(base.binDir, 'python3'),
    `#!/usr/bin/env bash\nexec "${REAL_PYTHON3}" "$@"\n`, { mode: 0o755 });
  // Hermetic lsof: no listeners → only declared ports drive selection.
  writeFileSync(path.join(base.binDir, 'lsof'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  return { ...base, pm2CallsLog };
}

function pm2Calls(logPath: string): string[] {
  return existsSync(logPath)
    ? readFileSync(logPath, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
    : [];
}

test('1d e2e REGRESSION GUARD: deploy on the live-box roster (canonical cc-prod) must not delete/stop ANY app', async () => {
  const fixture = buildPortFightFixture(liveBoxJlist());
  try {
    const { exitCode, stderr } = runDeploy(fixture, {}, { pm2App: 'cc-prod' });
    assert.strictEqual(exitCode, 0,
      `Expected green deploy, got exit ${exitCode}.\nstderr:\n${stderr}`);

    const calls = pm2Calls(fixture.pm2CallsLog);
    const kills = calls.filter((c) => /^(delete|stop)\b/.test(c));
    assert.deepStrictEqual(kills, [],
      'The port-blind bug deleted blackceo-cc-demo-interview and blackceo-cc-demo-dashboard here. ' +
      `No delete/stop may be issued when nothing fights for the canonical port. Got: ${JSON.stringify(kills)}`);

    assert.ok(calls.some((c) => c === 'restart cc-prod --update-env --stop-exit-codes 78'),
      `Phase 4 must restart the canonical app. pm2 calls: ${JSON.stringify(calls)}`);
  } finally {
    fixture.cleanup();
  }
});

test('1d e2e: a zombie declared on the canonical port IS deleted; apps on other ports are untouched', async () => {
  const fixture = buildPortFightFixture([
    {
      name: 'blackceo-command-center', pid: 99990010,
      pm2_env: { name: 'blackceo-command-center', status: 'online', args: ['scripts/cc-start.sh', '--port', '4000'], env: { CC_PORT: '4000' } },
    },
    {
      name: 'mission-control', pid: 0,
      pm2_env: { name: 'mission-control', status: 'stopped', args: ['scripts/cc-start.sh', '--port', '4000'], env: {} },
    },
    {
      name: 'blackceo-cc-demo-dashboard', pid: 99990003,
      pm2_env: { name: 'blackceo-cc-demo-dashboard', status: 'online', args: ['scripts/cc-start.sh', '--port', '4601'], env: { CC_PORT: '4601' } },
    },
  ]);
  try {
    const { exitCode, stderr } = runDeploy(fixture, {}, { pm2App: 'blackceo-command-center' });
    assert.strictEqual(exitCode, 0,
      `Expected green deploy, got exit ${exitCode}.\nstderr:\n${stderr}`);

    const calls = pm2Calls(fixture.pm2CallsLog);
    assert.ok(calls.includes('delete mission-control'),
      `The :4000-declared zombie must be deleted. pm2 calls: ${JSON.stringify(calls)}`);
    const demoKills = calls.filter((c) => /^(delete|stop)\b.*demo/.test(c));
    assert.deepStrictEqual(demoKills, [],
      `The demo app on :4601 must never be touched. Got: ${JSON.stringify(demoKills)}`);
  } finally {
    fixture.cleanup();
  }
});

test('P1 integration (b): good deploy + APP_DIR under /data-like path → exit 0, new build installed', async () => {
  const healthJson = '{"green":true,"timestamp":"2026-06-10T00:00:00Z","checks":{"http":true}}';
  const fixture = buildDataPathFixture({
    buildExitCode: 0,
    healthExitCode: 0,
    healthJson,
    liveNextExists: true,
  });
  try {
    const { exitCode, stderr } = runDeploy(fixture);

    // Must exit 0 (success)
    assert.strictEqual(exitCode, 0,
      `P1 integration: expected exit 0 (good deploy) with APP_DIR under /data-like path, ` +
      `got exit ${exitCode}.\nstderr:\n${stderr}`);

    // New BUILD_ID must be installed
    const buildIdPath = path.join(fixture.appDir, '.next', 'BUILD_ID');
    assert.ok(existsSync(buildIdPath), '.next/BUILD_ID must exist after good deploy');
    const installedBuildId = readFileSync(buildIdPath, 'utf8').trim();
    assert.strictEqual(installedBuildId, 'new-build-id',
      `Expected new BUILD_ID 'new-build-id' to be installed for /data-like APP_DIR`);

    // Success receipt must appear
    assert.ok(
      stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `Success receipt must appear for good deploy with /data-like APP_DIR.\nstderr:\n${stderr}`
    );
  } finally {
    fixture.cleanup();
  }
});

// ─── Interpreter-resolution pin (finding 35 regression) ───────────────────────
// The DB snapshot and its restore-verifier are the ONLY rollback source, and
// the base fixture puts a drain-stdin/exit-0 `python3` shim first on PATH —
// exactly the interpreter that made the suite lie before. The deploy must
// PROVE an interpreter runs SQLite's online backup rather than trust the name:
// the pinned test asserts a real snapshot is produced and the interpreter that
// produced it is NOT the shim.

/** Non-empty backup files this deploy created for the fixture DB */
function autodeployBackups(appDir: string): string[] {
  const dir = path.dirname(path.join(appDir, 'mission-control.db'));
  return readdirSync(dir)
    .filter((n) => /\.backup\.autodeploy\.\d{8}-\d{6}$/.test(n))
    .map((n) => path.join(dir, n));
}

test('interpreter pin: a drain-and-exit-0 python3 shim is never trusted; a real snapshot is still produced', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0 });
  try {
    // The snapshot is manual opt-in only (Trevor 2026-12-21); this pin tests the opt-in path.
    const { exitCode, stderr } = runDeploy(fixture, { CC_DB_BACKUP: '1' });
    assert.strictEqual(exitCode, 0,
      `Expected a green deploy with a real interpreter. Got exit ${exitCode}.\nstderr:\n${stderr}`);

    // The interpreter that ran the snapshot must be a REAL one: named in the
    // receipt and not the shim sitting in the fixture's own bin dir.
    assert.ok(stderr.includes('DB snapshot interpreter:'),
      `The deploy must report which interpreter it proved.\nstderr:\n${stderr}`);
    const named = /DB snapshot interpreter: (\S+)/.exec(stderr)?.[1] ?? '';
    assert.ok(named.startsWith('/'),
      `Interpreter must be reported as an absolute path, got '${named}'`);
    assert.ok(!named.startsWith(fixture.binDir),
      `Interpreter resolved to the fixture shim (${named}); the shim would make every DB assertion vacuous`);

    const backups = autodeployBackups(fixture.appDir);
    assert.strictEqual(backups.length, 1,
      `Expected exactly one deploy backup, got ${JSON.stringify(backups)}`);
    const magic = readFileSync(backups[0]).subarray(0, 16).toString('binary');
    assert.strictEqual(magic, 'SQLite format 3 ',
      `The snapshot must be a real SQLite image, not a placeholder`);
  } finally {
    fixture.cleanup();
  }
});

test('interpreter pin: an unusable CC_PYTHON aborts (exit 2) instead of silently falling back', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0 });
  try {
    const shim = path.join(fixture.binDir, 'python3'); // drain stdin, exit 0
    const { exitCode, stderr } = runDeploy(fixture, { CC_PYTHON: shim, CC_DB_BACKUP: '1' });
    assert.strictEqual(exitCode, 2,
      `A pinned interpreter that cannot do the backup must abort the deploy, got exit ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('ATOMIC DEPLOY ABORTED'),
      `Expected a pre-flight abort receipt.\nstderr:\n${stderr}`);
    assert.ok(!stderr.includes('ATOMIC DEPLOY SUCCESS'),
      `A refused interpreter must never report success.\nstderr:\n${stderr}`);
  } finally {
    fixture.cleanup();
  }
});

// ─── No automatic DB copy (Trevor 2026-12-21: clients ran out of disk) ───────
// Default deploy (no --db-backup, no CC_DB_BACKUP=1) makes NO database copy,
// is not refused for lack of one, and the code/build rollback still works.

test('default deploy: green end to end with NO database copy and no interpreter demand', async () => {
  const fixture = buildFixture({ buildExitCode: 0, healthExitCode: 0 });
  try {
    const { exitCode, stderr } = runDeploy(fixture, { CC_DB_BACKUP: '', CC_PYTHON: '/nonexistent/python3' });
    assert.strictEqual(exitCode, 0, `Default deploy must be green without a snapshot. Got exit ${exitCode}.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('ATOMIC DEPLOY SUCCESS'), `Expected the success receipt.\nstderr:\n${stderr}`);
    assert.ok(stderr.includes('No database copy made (default'), `Expected the no-copy log line.\nstderr:\n${stderr}`);
    assert.deepStrictEqual(autodeployBackups(fixture.appDir), [], 'A default deploy must create NO database copy');
  } finally {
    fixture.cleanup();
  }
});

test('default deploy: failed health still rolls the code back; receipt says the DB snapshot restore was skipped', async () => {
  const fixture = buildFixture({
    buildExitCode: 0,
    healthExitCode: 1,
    healthJson: '{"green":false,"timestamp":"2026-06-10T00:00:00Z","checks":{"http":false}}',
    rollbackHealthExitCode: 0,
    liveNextExists: true,
  });
  try {
    const { exitCode, stderr } = runDeploy(fixture, { CC_DB_BACKUP: '' });
    assert.strictEqual(exitCode, 1, `Expected exit 1 (rolled back). Got ${exitCode}.\nstderr:\n${stderr}`);
    const restored = readFileSync(path.join(fixture.appDir, '.next', 'BUILD_ID'), 'utf8').trim();
    assert.strictEqual(restored, 'old-build-id', 'Code rollback must restore the old build without a DB snapshot');
    assert.ok(stderr.includes('database snapshot restore skipped'), `Receipt must say the DB restore was skipped.\nstderr:\n${stderr}`);
    assert.deepStrictEqual(autodeployBackups(fixture.appDir), [], 'A default deploy must create NO database copy');
  } finally {
    fixture.cleanup();
  }
});

test('interpreter pin: the capability probe is load-bearing in the shipped script', () => {
  const src = readFileSync(path.join(process.cwd(), 'scripts', 'atomic-deploy.sh'), 'utf8');
  // A name-only `command -v python3` re-opens the hole this pin exists for.
  // The probe must demand work (sqlite3 + Connection.backup) AND a token.
  assert.ok(src.includes('_cc_resolve_python()'), 'must resolve the interpreter');
  assert.ok(src.includes('_cc_python_capable()'), 'must probe interpreter capability');
  assert.ok(src.includes('hasattr(sqlite3.Connection,"backup")'),
    'the probe must require Connection.backup(), not just an interpreter name');
  assert.ok(src.includes('_CC_PY_PROBE_TOKEN'), 'the probe must require a positive token, not exit 0');
  assert.ok(/"\$PY_SQLITE" -I - /.test(src),
    'the snapshot/verifier must run through the resolved interpreter');
  assert.ok(src.includes('DB_BACKUP_VERIFY_OUT'), 'the restore verifier must prove it ran');
});
