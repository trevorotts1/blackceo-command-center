#!/usr/bin/env bash
# launchd-isolation.test.sh — no test reaches the real launchctl of the machine it runs on.
#
# A green deploy runs scripts/install-watchdog-cc.sh, which loads
# com.blackceo.watchdog-cc into gui/<uid>. launchd goes by user id, so a test's
# throwaway HOME does not isolate it: running the deploy tests on a Mac replaced
# that Mac's live job with one pointing at a deleted temp folder.
#
# HOW: a launchctl that records its calls sits LAST on PATH, where the machine's
# own would be found after every stub a test puts in front. The macOS branch is
# forced, since CI is Linux. BASH_ENV counts installer runs, so a harness that
# stops reaching the installer cannot pass by doing nothing.
#
#   C   control: with no test variable set, the installer calls launchctl exactly
#       as it does on a real Mac, and the recorder sees it
#   H   the real deploy harnesses, one file run by hand
#   N   the real deploy harnesses, with the setup of `npm run test:unit`
#   F   a new test that stubs nothing: run by hand, and under that setup with an
#       environment it builds from scratch
#   S   install-watchdog-cc.test.sh, run with bash, reaches only its own fake
#
# CI ONLY. It lets launchctl calls through on purpose, so it refuses to start on
# a machine that has a real one.
#
# Run: bash tests/unit/launchd-isolation.test.sh

set -uo pipefail

if [[ "$(uname -s)" == "Darwin" ]] || command -v launchctl >/dev/null 2>&1; then
  echo "REFUSED: this machine has a real launchctl. This test runs in CI (Linux) only."
  exit 2
fi

cd "$(dirname "${BASH_SOURCE[0]}")/../.." || exit 1

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  ok   - %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL - %s\n' "$1"; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/launchd-isolation.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/machine" "$WORK/home"
CALLS="$WORK/launchctl-calls.log"; RUNS="$WORK/installer-runs.log"

printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s"\n' "$CALLS" > "$WORK/machine/launchctl"
chmod +x "$WORK/machine/launchctl"
printf 'case "$0" in *install-watchdog-cc.sh) echo run >> "%s" ;; esac\n' "$RUNS" > "$WORK/witness.sh"

export PATH="$PATH:$WORK/machine" BASH_ENV="$WORK/witness.sh" WATCHDOG_INSTALL_PLATFORM=darwin

# run <label> <command...>: the command passes, reaches the installer, and never the machine's launchctl.
run() {
  local label="$1" rc; shift
  : > "$CALLS"; : > "$RUNS"
  "$@" > "$WORK/out" 2>&1; rc=$?
  [[ $rc -eq 0 ]] && ok "$label: passes" || bad "$label: exit $rc: $(tail -25 "$WORK/out")"
  [[ -s "$RUNS" ]] && ok "$label: ran the installer $(wc -l < "$RUNS" | tr -d ' ') time(s)" || bad "$label: never reached the installer, so it proves nothing"
  if [[ -s "$CALLS" ]]; then
    bad "$label: reached the machine's real launchctl:"
    sort "$CALLS" | uniq -c | awk '{ n = $1; $1 = ""; print "         " n " x launchctl" $0 }' | head -20
  else
    ok "$label: never reached the machine's launchctl"
  fi
}

echo "[C] control: no test variable set"
HOME="$WORK/home" bash scripts/install-watchdog-cc.sh > "$WORK/out" 2>&1
WANT="print gui/$(id -u)/com.blackceo.watchdog-cc
bootout gui/$(id -u)/com.blackceo.watchdog-cc
bootstrap gui/$(id -u) $WORK/home/Library/LaunchAgents/com.blackceo.watchdog-cc.plist"
[[ "$(cat "$CALLS" 2>/dev/null)" == "$WANT" ]] \
  && ok "C: the installer asks for the job's pid (read-only), calls bootout, then bootstrap, and the recorder sees all three" \
  || bad "C: expected [$WANT], recorded [$(cat "$CALLS" 2>/dev/null)]"
grep -q 'loaded com.blackceo.watchdog-cc (launchctl bootstrap' "$WORK/out" && ! grep -q 'TEST HOOK' "$WORK/out" \
  && ok "C: its output is the real Mac's output" || bad "C: output was: $(cat "$WORK/out")"

# The node flags of `npm run test:unit`, read from package.json so they cannot drift.
SETUP="$(node -p "require('./package.json').scripts['test:unit'].split(' --test ')[0].replace(/^node /, '')")"

for f in tests/unit/pres046-frozen-source.test.ts tests/unit/b2-atomic-deploy.test.ts; do
  echo "[H] by hand: $f";  run "H $(basename "$f")" node --import tsx --test "$f"
  # shellcheck disable=SC2086  # SETUP is a list of flags
  echo "[N] npm setup: $f"; run "N $(basename "$f")" node $SETUP --test "$f"
done

cat > "$WORK/forgets.test.mjs" <<'FORGETS'
import test from 'node:test';
import { spawnSync } from 'node:child_process';
test('a new test that stubs nothing', () => {
  const { PATH, BASH_ENV, WATCHDOG_INSTALL_PLATFORM, FORGETS_HOME: HOME } = process.env;
  const own = { PATH, BASH_ENV, WATCHDOG_INSTALL_PLATFORM, HOME };
  spawnSync('bash', ['scripts/install-watchdog-cc.sh'], { env: process.env.FORGETS_SCRUB ? own : { ...process.env, HOME } });
});
FORGETS
export FORGETS_HOME="$WORK/home"
echo "[F] a new test that stubs nothing"
run "F by hand" node --test "$WORK/forgets.test.mjs"
# shellcheck disable=SC2086
FORGETS_SCRUB=1 run "F npm setup, environment built from scratch" node $SETUP --test "$WORK/forgets.test.mjs"

echo "[S] the installer's own test"
run "S install-watchdog-cc.test.sh" bash tests/unit/install-watchdog-cc.test.sh

printf '\n[launchd-isolation] %d passed, %d failed\n' "$PASS" "$FAIL"
[[ "$FAIL" -eq 0 ]]
