#!/usr/bin/env bash
# watchdog-survives-rebuild.test.sh — a rebuild started by the watchdog ends with the watchdog loaded.
#
# THE DEFECT: launchd ran watchdog-cc.sh, which started its authorized rebuild.
# The new build went live and healthy, and step 5 of atomic-deploy.sh ran
# install-watchdog-cc.sh, which booted out the very job it was running in.
# launchd ends every process of a job on bootout, so the installer, the deploy
# and the watchdog died there: no watchdog loaded, the deploy's record still at
# HEALTH_CHECK, .next.rollback still on disk, rebuild.lock still held.
#
#   A  the installer alone, run by a fake launchd job
#   B  the whole incident: the real watchdog, deploy and installer in one job
#   C  the next deploy after a run that did end there
#   D  the next watchdog pass after a run that did end there
#
# The fake launchctl does what launchd did: a job is a process group, and
# bootout ends all of it, the caller included.
#
# Fixture-only: HOME, the app, the state and the logs are in a temp dir, and
# launchctl, pm2, npm, curl and crontab are fakes first on PATH. Nothing on this
# machine is loaded, built, started or stopped.
#
# Run: bash tests/unit/watchdog-survives-rebuild.test.sh

set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../setup/no-real-launchctl.sh"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPTS="${SCRIPTS_DIR:-$REPO_ROOT/scripts}"   # another copy of scripts/, for a mutation proof

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  ok   - %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL - %s\n' "$1"; }
check() { local what="$1"; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }

LABEL="com.blackceo.watchdog-cc"
RELOAD="com.blackceo.reload-watchdog-cc"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/wd-survives.XXXXXX")" && WORK="$(cd "$WORK" && pwd -P)" || exit 1
job_pid() { local p; p="$(cat "$FAKE_LAUNCHD/$1.pid" 2>/dev/null)"; [[ -n "$p" ]] && kill -0 "$p" 2>/dev/null && printf '%s' "$p"; }
cleanup() {
  local p
  for p in "$WORK"/box.*/launchd/*.pid; do [[ -f "$p" ]] && kill -KILL -- "-$(cat "$p")" 2>/dev/null; done
  [[ -n "${KEEP_WORK:-}" ]] && echo "kept: $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$WORK/bin" "$WORK/tmp"

# ── fakes ────────────────────────────────────────────────────────────────────
cat > "$WORK/bin/launchctl" <<'FAKELC'
#!/usr/bin/env python3
import os, plistlib, signal, sys, time
S = os.environ['FAKE_LAUNCHD']
f = lambda label, ext: os.path.join(S, label + '.' + ext)

def read(path):
    try:
        with open(path) as fh: return fh.read().strip()
    except OSError:
        return ''

def write(path, text):
    with open(path, 'w') as fh: fh.write(text)

def pid(label):
    try:
        p = int(read(f(label, 'pid'))); os.kill(p, 0); return p
    except (ValueError, OSError):
        return 0

def start(label):
    with open(f(label, 'loaded'), 'rb') as fh: job = plistlib.load(fh)
    child = os.fork()
    if child:
        write(f(label, 'pid'), str(child)); return
    os.setsid()                                   # a job is a process group of its own
    write(f(label, 'pid'), str(os.getpid()))
    env = dict(os.environ)
    env.update((k, v) for k, v in job.get('EnvironmentVariables', {}).items() if k != 'PATH')
    env['XPC_SERVICE_NAME'] = label               # launchd sets this for whatever it starts
    out = os.open(job['StandardErrorPath'], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    os.dup2(os.open(os.devnull, os.O_RDONLY), 0); os.dup2(out, 1); os.dup2(out, 2)
    os.execvpe(job['ProgramArguments'][0], job['ProgramArguments'], env)

verb, args = sys.argv[1], sys.argv[2:]
label = args[-1].rsplit('/', 1)[-1] if args else ''
label = label[:-6] if label.endswith('.plist') else label
loaded = os.path.exists(f(label, 'loaded'))
jobs = [n[:-7] for n in os.listdir(S) if n.endswith('.loaded')]
caller = next((j for j in jobs if pid(j) == os.getpgrp()), 'outside')
with open(os.path.join(S, 'calls'), 'a') as fh: fh.write(f'{caller} {verb} {label}\n')

if verb == 'print':
    if not loaded or (caller != 'outside' and caller == read(os.path.join(S, 'print-fails-for'))): sys.exit(113)
    print(f'{args[0]} = {{\n\tactive count = 1\n\tstate = ' + ('running' if pid(label) else 'not running'))
    if pid(label): print(f'\tpid = {pid(label)}')
    print('}')
elif verb == 'list':
    for j in jobs: print(f'{pid(j) or "-"}\t0\t{j}')
elif verb == 'bootstrap':
    left = int(read(os.path.join(S, 'fail-bootstrap')) or 0)
    if left: write(os.path.join(S, 'fail-bootstrap'), str(left - 1))
    if left or loaded or label == read(os.path.join(S, 'refuse')): sys.exit(5)   # Input/output error
    with open(args[-1], 'rb') as src, open(f(label, 'loaded'), 'wb') as dst: dst.write(src.read())
    start(label)                                  # both plists say RunAtLoad
elif verb == 'kickstart':
    if not loaded or label == read(os.path.join(S, 'refuse')): sys.exit(113)
    if not pid(label): start(label)
elif verb == 'bootout':
    if not loaded: sys.exit(3)                    # No such process
    group = pid(label)
    os.remove(f(label, 'loaded'))
    if group:
        killer = os.fork()
        if killer == 0:
            os.setsid()
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try: os.killpg(group, sig)
                except OSError: pass
                time.sleep(0.3)
            os._exit(0)
        os.waitpid(killer, 0)
# load / unload: the legacy verbs exit 0 whatever happened, and load nothing here
FAKELC
cat > "$WORK/bin/pm2" <<'FAKEPM2'
#!/usr/bin/env bash
case "${1:-}" in jlist) echo '[]' ;; list) echo blackceo-command-center ;; ls) echo pm2-logrotate ;; esac
exit 0
FAKEPM2
cat > "$WORK/bin/npm" <<'FAKENPM'
#!/usr/bin/env bash
if [[ "$1" == ci ]]; then
  mkdir -p node_modules/better-sqlite3
  echo '{"name":"better-sqlite3","version":"0.0.0","main":"index.js"}' > node_modules/better-sqlite3/package.json
  echo 'module.exports = class { prepare() { return { get: () => ({ answer: 42 }) }; } close() {} };' > node_modules/better-sqlite3/index.js
elif [[ "$1 ${2:-}" == "run build" ]]; then
  [[ -z "${FAKE_BUILD_FAILS:-}" ]] || exit 1
  mkdir -p "$NEXT_DIST_DIR"; echo build-new > "$NEXT_DIST_DIR/BUILD_ID"
fi
exit 0
FAKENPM
printf '#!/bin/sh\nexit 0\n' > "$WORK/bin/curl"
printf '#!/bin/sh\necho "no test may touch a crontab" >&2\nexit 1\n' > "$WORK/bin/crontab"
printf '#!/bin/sh\nexec /bin/sleep 0.1\n' > "$WORK/bin/sleep"
chmod +x "$WORK/bin/"*
# The deploy puts its node's directory first on PATH when PATH finds another node; this way that is this directory.
ln -s "$(node -p process.execPath)" "$WORK/bin/node"

export PATH="$WORK/bin:$PATH" TMPDIR="$WORK/tmp" CC_NODE_BIN="$WORK/bin/node"
export WATCHDOG_INSTALL_PLATFORM=darwin WATCHDOG_ALERT_LOG="$WORK/alerts.log" WATCHDOG_MIN_FREE_MB=1
export CC_POST_SWITCH_WAIT=0 CC_HEALTH_RETRIES=1 CC_HEALTH_RETRY_WAIT=0 CC_DISK_MIN_GB=1
CC_PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"; export CC_PORT
unset XPC_SERVICE_NAME CC_APP_DIR CC_PUBLIC_URL DATABASE_PATH CC_DB_BACKUP WATCHDOG_STATE_DIR WATCHDOG_CANONICAL_DIR
for t in launchctl pm2 npm curl crontab sleep node; do
  [[ "$(command -v "$t")" == "$WORK/bin/$t" ]] || { echo "FATAL: the fake $t is not first on PATH"; exit 1; }
done
# The assertions need the installer to really call launchctl, now that this file's fake is what it calls.
unset WATCHDOG_INSTALL_NO_LAUNCHCTL NODE_TEST_CONTEXT

# Every case gets a box of its own: a home and a launchd with nothing loaded.
BOX=0
new_box() {
  BOX=$((BOX+1)); export HOME="$WORK/box.$BOX/home" FAKE_LAUNCHD="$WORK/box.$BOX/launchd"
  mkdir -p "$HOME" "$FAKE_LAUNCHD"
  LOG="$HOME/Library/Logs/openclaw/watchdog-cc.log"; RELOAD_PLIST="$HOME/Library/Logs/openclaw/$RELOAD.plist"
  RUN="$WORK/box.$BOX/run"
}
loaded()      { [[ -f "$FAKE_LAUNCHD/$LABEL.loaded" ]]; }
loaded_port() { sed -n '/WATCHDOG_PORT/{n;s/.*<string>\(.*\)<\/string>.*/\1/p;}' "$FAKE_LAUNCHD/$LABEL.loaded" 2>/dev/null; }
calls()       { grep -c -- "$1" "$FAKE_LAUNCHD/calls" 2>/dev/null || true; }
settle() {  # until no job runs (60s at most)
  local i
  for ((i = 0; i < 300; i++)); do
    [[ -n "$(job_pid "$LABEL")" || -n "$(job_pid "$RELOAD")" ]] || { rm -f "$FAKE_LAUNCHD"/*.pid; return 0; }
    /bin/sleep 0.2
  done
  return 1
}

# ═══ A. the installer inside a job ═══════════════════════════════════════════
mkdir -p "$WORK/a/scripts"
cp "$SCRIPTS/install-watchdog-cc.sh" "$WORK/a/scripts/"
INSTALLER="$WORK/a/scripts/install-watchdog-cc.sh"
# Stands for one run of the watchdog: whatever the case asks for, then the rest of the run.
cat > "$WORK/a/scripts/watchdog-cc.sh" <<'RUNNER'
#!/usr/bin/env bash
run="$(dirname "$FAKE_LAUNCHD")/run"
[[ -f "$run.sh" ]] || exit 0
mv "$run.sh" "$run.now"
printf '\n/bin/sleep 0.5\necho finished > "%s"\n' "$run.finished" >> "$run.now"
# With $run.alias the same process goes on under another name, so only its pid tells that it is the job.
[[ -f "$run.alias" ]] && exec -a "$(cat "$run.alias")" bash "$run.now" > "$run.out" 2>&1
bash "$run.now" > "$run.out" 2>&1
RUNNER
installed() { new_box; bash "$INSTALLER" --port 4000 > "$RUN.first" 2>&1; settle; : > "$FAKE_LAUNCHD/calls"; }
inside() { printf '%s\n' "$1" > "$RUN.sh"; rm -f "$RUN.finished"; launchctl kickstart "gui/$(id -u)/$LABEL"; settle; }
survived() { [[ -f "$RUN.finished" && "$(calls "^$LABEL bootout")" == 0 ]]; }
one_shot_gone() { [[ ! -e "$FAKE_LAUNCHD/$RELOAD.loaded" && ! -e "$RELOAD_PLIST" ]]; }
said() { grep -q -- "$1" "$RUN.out" 2>/dev/null; }
export INSTALLER

echo "[A1] inside the job, a changed plist"
installed
inside 'bash "$INSTALLER" --port 4100; echo "rc=$?"'
check "A1: the run was not ended by its own reinstall" survived
check "A1: the job is loaded at the end, with the new plist" test "$(loaded_port)" = 4100
check "A1: the installer returned 0" said 'rc=0'
check "A1: and says who does the reload" said "$RELOAD loads the new schedule"
check "A1: the one-shot did the reload" test "$(calls "^$RELOAD bootstrap $LABEL")" = 1
check "A1: and logged it to the watchdog log" grep -q "loaded $LABEL" "$LOG"
check "A1: and removed itself, job and plist" one_shot_gone

echo "[A2] inside the job, one ancestor sign alone, the environment scrubbed"
installed
echo some-other-name > "$RUN.alias"
inside 'env -u XPC_SERVICE_NAME bash "$INSTALLER" --port 4100'
check "A2: by the pid launchd reports: the run was not ended by its own reinstall" survived
check "A2: by the pid launchd reports: the job is loaded at the end, with the new plist" test "$(loaded_port)" = 4100
installed
echo "$LABEL" > "$FAKE_LAUNCHD/print-fails-for"
inside 'env -u XPC_SERVICE_NAME bash "$INSTALLER" --port 4100'
check "A2: by the ancestor watchdog-cc.sh: the run was not ended by its own reinstall" survived
check "A2: by the ancestor watchdog-cc.sh: the job is loaded at the end, with the new plist" test "$(loaded_port)" = 4100

echo "[A3] the environment sign alone: the job is not among the ancestors"
# On current macOS a script started like this reads 0, so there the case cannot be set up; CI runs it.
echo 'echo "${XPC_SERVICE_NAME:-}"' > "$WORK/name.sh"; XPC_SERVICE_NAME="$LABEL" bash "$WORK/name.sh" > "$WORK/name.out"
if [[ "$(cat "$WORK/name.out")" == "$LABEL" ]]; then
  installed
  XPC_SERVICE_NAME="$LABEL" bash "$INSTALLER" --port 4100 > "$RUN.out" 2>&1
  settle
  check "A3: this process booted nothing out" test "$(calls '^outside bootout')" = 0
  check "A3: the job is loaded at the end, with the new plist" test "$(loaded_port)" = 4100
else
  echo "  skip - this system does not pass XPC_SERVICE_NAME on to a script"
fi

echo "[A4] inside the job, an unchanged plist"
installed
inside 'bash "$INSTALLER" --port 4000; echo "rc=$?"'
check "A4: the run was not ended by its own reinstall" survived
check "A4: it says there is nothing to reload" said 'nothing to reload'
check "A4: with rc 0" said 'rc=0'
check "A4: no one-shot was started" test "$(calls bootstrap)" = 0
check "A4: the job is still loaded" loaded

echo "[A5] inside the job, the one-shot cannot be started"
installed
echo "$RELOAD" > "$FAKE_LAUNCHD/refuse"
inside 'bash "$INSTALLER" --port 4100; echo "rc=$?"'
check "A5: the run was not ended by its own reinstall" survived
check "A5: the old job stays loaded" test "$(loaded_port)" = 4000
check "A5: it says the new schedule is not active yet" said 'NOT ACTIVE yet'
check "A5: with rc 1" said 'rc=1'
rm -f "$FAKE_LAUNCHD/refuse"
inside 'bash "$INSTALLER" --port 4100'
check "A5: the next run still does that reload, although the plist on disk is the new one already" test "$(loaded_port)" = 4100

echo "[A6] inside the job, two reinstalls in one run"
installed
inside 'bash "$INSTALLER" --port 4100; bash "$INSTALLER" --port 4200'
check "A6: the run was not ended by its own reinstall" survived
check "A6: one one-shot, not two" test "$(calls "bootstrap $RELOAD")" = 1
check "A6: the last plist is the one loaded" test "$(loaded_port)" = 4200
check "A6: the one-shot removed itself" one_shot_gone

echo "[A7] not inside: as before"
installed
XPC_SERVICE_NAME=0 bash "$INSTALLER" --port 4100 > "$RUN.out" 2>&1; RC=$?
settle
check "A7: this process does bootout, then bootstrap, and starts no one-shot" \
  test "$(grep -v ' print ' "$FAKE_LAUNCHD/calls")" = "outside bootout $LABEL
outside bootstrap $LABEL"
check "A7: rc 0 and the new plist is loaded" test "$RC:$(loaded_port)" = 0:4100

echo "[A8] not inside, bootstrap fails while the old job is still leaving"
installed
echo 1 > "$FAKE_LAUNCHD/fail-bootstrap"
bash "$INSTALLER" --port 4100 > "$RUN.out" 2>&1; RC=$?
settle
check "A8: a retry loads it: rc 0 and the new plist is loaded" test "$RC:$(loaded_port)" = 0:4100
check "A8: before any legacy verb" test "$(calls ' load ')" = 0
echo 99 > "$FAKE_LAUNCHD/fail-bootstrap"
bash "$INSTALLER" --port 4300 > "$RUN.out" 2>&1; RC=$?
check "A8: when nothing loads it, rc 1, although launchctl load exits 0" test "$RC" = 1
check "A8: and it says so" said 'would not load it'

# ═══ B. the incident ═════════════════════════════════════════════════════════
export RED_JSON='{"pass":false,"indeterminate":false,"refusal":{"receipt_present":true,"receipt_current":true,"reason":"stale_build","exit":"78"},"service_status":"stopped"}'
export HEALTHY="$WORK/healthy-builds"
new_app() {  # $1 = the build that is live
  new_box
  APP="$WORK/box.$BOX/app"; STATE="$APP/.cc-state"; TX="$APP/.atomic-deploy-transaction.json"
  mkdir -p "$APP/scripts" "$APP/src" "$APP/.next" "$STATE"
  cp "$SCRIPTS/atomic-deploy.sh" "$SCRIPTS/install-watchdog-cc.sh" "$SCRIPTS/watchdog-cc.sh" "$APP/scripts/"
  cp -R "$SCRIPTS/lib" "$APP/scripts/"
  # Healthy when the live build is one the case calls good.
  cat > "$APP/scripts/cc-health-check.sh" <<'FAKEHC'
#!/usr/bin/env bash
grep -qx "$(cat "$(dirname "$0")/../.next/BUILD_ID")" "$HEALTHY" && { echo '{"pass":true}'; exit 0; }
printf '%s\n' "$RED_JSON"; exit 1
FAKEHC
  chmod +x "$APP/scripts/"*.sh
  echo 'export const a = 1;' > "$APP/src/a.ts"
  echo '{"name":"fixture","version":"1.0.0"}' > "$APP/package.json"
  echo '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"packages":{}}' > "$APP/package-lock.json"
  echo 'module.exports = { apps: [] };' > "$APP/ecosystem.config.cjs"
  printf '%s\n' 'node_modules*' '.node_modules*' '.next*' .cc-state '.atomic-deploy*' '.release-candidate*' .deploy-rollback-state.json > "$APP/.gitignore"
  git -C "$APP" init -q
  git -C "$APP" add -A
  git -C "$APP" -c user.name=fixture -c user.email=fixture@example.invalid commit -qm fixture
  (cd "$APP" && npm ci)
  echo "$1" > "$APP/.next/BUILD_ID"
  echo build-new > "$HEALTHY"
}
deploy() { "$BASH" "$APP/scripts/atomic-deploy.sh" --app-dir "$APP" --pm2-app blackceo-command-center > "$RUN.out" 2>&1; }
live_is() { [[ "$(cat "$APP/.next/BUILD_ID" 2>/dev/null)" == "$1" ]]; }
rollback_is() { [[ "$(cat "$APP/.next.rollback/BUILD_ID" 2>/dev/null)" == "$1" ]]; }
material_kept() { [[ -d "$APP/.next.rollback" && -d "$APP/.node_modules.rollback.111" ]]; }
nothing_left() {
  local left
  left="$(find "$APP" -maxdepth 1 \( -name '.next.rollback' -o -name '.next.old.*' -o -name '.node_modules.rollback.*' \
    -o -name '.release-candidate.*' -o -name '.atomic-deploy-transaction.json' \))"
  [[ -z "$left" ]] || { printf '         left: %s\n' $left; return 1; }
}

echo "[B] launchd runs the watchdog, the watchdog rebuilds, step 5 reinstalls the watchdog"
new_app build-old
# RunAtLoad starts the first pass: the app refuses its stale build, so that pass rebuilds.
bash "$APP/scripts/install-watchdog-cc.sh" --port "$CC_PORT" > "$RUN.first" 2>&1
check "B: the run came to an end" settle
check "B: the new build is live" live_is build-new
check "B: the deploy reached its last line" grep -q 'Box watchdog scheduled' "$STATE/rebuild.log"
grep -q 'Terminated' "$STATE/rebuild.log" && bad "B: rebuild.log ends as it did on that Mac: $(tail -1 "$STATE/rebuild.log")"
check "B: the watchdog is loaded" loaded
check "B: with the schedule step 5 wrote" grep -qs WATCHDOG_CC_APP_NAMES "$FAKE_LAUNCHD/$LABEL.loaded"
check "B: the record is finished and nothing of the run is left in the app directory" nothing_left
check "B: the watchdog released its rebuild lock" test ! -e "$STATE/rebuild.lock"
grep -q 'REBUILD: attempt . FAILED' "$LOG" && bad "B: the finished rebuild was recorded as failed" || ok "B: the finished rebuild is not recorded as failed"
launchctl kickstart "gui/$(id -u)/$LABEL"; settle
check "B: a later pass is GREEN and closes the incident" grep -q RECOVERY "$LOG"

# ═══ C. the next deploy ══════════════════════════════════════════════════════
# That Mac was left with the record at HEALTH_CHECK, .next.rollback and rebuild.lock. A run ended a few lines
# earlier also leaves its dependency backup and a parked build, so those are here too.
left_behind() {  # $1 = pid in the record, $2 = build in the record (default: the live one)
  new_app build-live
  mkdir -p "$APP/.next.rollback" "$APP/.next.old.111" "$APP/.node_modules.rollback.111" "$STATE/rebuild.lock"
  echo build-before > "$APP/.next.rollback/BUILD_ID"
  echo '{"inventory_digest": "digest-live"}' > "$APP/.next/build-inventory.json"
  echo '{"failed_target_inventory_digest": "digest-live"}' > "$APP/.deploy-rollback-state.json"
  cat > "$TX" <<EOF
{ "schema": "atomic-deploy-transaction/1", "phase": "HEALTH_CHECK", "revision": "$(git -C "$APP" rev-parse HEAD)",
  "release_dir": "$APP/.release-candidate.111", "previous_deps_backup": "$APP/${3:-.node_modules.rollback.111}",
  "previous_next_park": "", "candidate_next_park": "", "candidate_deps_park": "",
  "build_id": "${2:-build-live}", "pid": $1, "updated_at": "2026-01-01T00:00:00.000Z" }
EOF
}
dead_pid() { bash -c 'echo $$'; }

echo "[C1] healthy, and the next deploy stops before it builds anything"
left_behind "$(dead_pid)"; echo build-live >> "$HEALTHY"
CC_DISK_MIN_GB=99999999 deploy; RC=$?
check "C1: that deploy stopped at its disk gate" test "$RC" = 2
check "C1: the healthy release is still live" live_is build-live
check "C1: the record is archived as finished" said 'receipt archived (green)'
check "C1: .next.rollback and the rest of that run are gone" nothing_left
check "C1: the rollback receipt for exactly this content is cleared, as a green deploy does" test ! -e "$APP/.deploy-rollback-state.json"

echo "[C2] healthy, and the next deploy goes through"
left_behind "$(dead_pid)"; echo build-live >> "$HEALTHY"
deploy; RC=$?
check "C2: that deploy is green and its build is live" test "$RC:$(cat "$APP/.next/BUILD_ID")" = 0:build-new
check "C2: nothing of either run is left" nothing_left

echo "[C3] NOT healthy: the only good copy survives, also when the next build fails"
left_behind "$(dead_pid)"
FAKE_BUILD_FAILS=1 deploy; RC=$?
check "C3: the failed build stopped that deploy" test "$RC" = 2
check "C3: the live build was not touched" live_is build-live
check "C3: .next.rollback is still the build before it" rollback_is build-before
check "C3: the dependency backup is still there" test -d "$APP/.node_modules.rollback.111"
FAKE_BUILD_FAILS=1 deploy
check "C3: and after one more failed build, with no record left to go by" rollback_is build-before
deploy; RC=$?
check "C3: a good build then replaces the bad one" test "$RC:$(cat "$APP/.next/BUILD_ID")" = 0:build-new
check "C3: and .next.rollback goes with that green deploy" test ! -e "$APP/.next.rollback"

echo "[C4] controls: what is not proven finished is not cleaned"
bash -c 'exec -a atomic-deploy.sh /bin/sleep 120' & RUNNING=$!
left_behind "$RUNNING"; echo build-live >> "$HEALTHY"
CC_DISK_MIN_GB=99999999 deploy
check "C4: that deploy is still running: its rollback material stays" material_kept
kill "$RUNNING" 2>/dev/null; wait "$RUNNING" 2>/dev/null
left_behind "$(dead_pid)" build-other; echo build-live >> "$HEALTHY"
CC_DISK_MIN_GB=99999999 deploy
check "C4: the record names another build than the live one: rollback material stays" material_kept
left_behind "$(dead_pid)" build-live .node_modules.rollback.111/../src; echo build-live >> "$HEALTHY"
CC_DISK_MIN_GB=99999999 deploy
check "C4: a record that names something else than a dependency backup deletes nothing of the app" test -f "$APP/src/a.ts"

# ═══ D. no deploy follows: the next watchdog pass ════════════════════════════
echo "[D] the next watchdog pass, with the lock and the attempts of the run that was ended"
pass() { WATCHDOG_SELF_HEAL=1 WATCHDOG_PORT="$CC_PORT" bash "$APP/scripts/watchdog-cc.sh" > "$RUN.out" 2>&1; }
left_behind "$(dead_pid)"; echo build-live >> "$HEALTHY"
echo '{"open_incident":"refusal-receipt"}' > "$STATE/incidents.json"
echo '{"rebuild_attempts":3,"last_rebuild_at":"2026-01-01T00:00:00Z"}' > "$STATE/rebuild-state.json"
pass; RC=$?
check "D: the pass is GREEN and closes the incident" said RECOVERY
check "D: rc 0, and the finished rebuild uses up no attempt" \
  test "$RC:$(python3 -c "import json;print(json.load(open('$STATE/rebuild-state.json'))['rebuild_attempts'])")" = 0:0
echo build-new > "$HEALTHY"; touch -t 202601010000 "$STATE/rebuild.lock"
pass
check "D: weeks later the old lock does not hold back a rebuild that is needed" live_is build-new
settle

printf '\n[watchdog-survives-rebuild] %d passed, %d failed\n' "$PASS" "$FAIL"
[[ "$FAIL" -eq 0 ]]
