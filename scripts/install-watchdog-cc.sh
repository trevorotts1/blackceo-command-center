#!/usr/bin/env bash
# scripts/install-watchdog-cc.sh — put the box watchdog on a schedule.
#
# WHY THIS EXISTS
# ---------------
# scripts/watchdog-cc.sh is the OUT-OF-PROCESS half of "the system checks
# itself": it runs cc-health-check.sh and, with WATCHDOG_SELF_HEAL=1, performs
# the bounded repairs it already implements (a stale-build rebuild, and a
# scheduler-stall `pm2 restart` capped by attempts + backoff). Its own header
# documented "Schedule (crontab): */5 * * * *" — but NOTHING in this repo ever
# installed that schedule. Measured on the operator Mac: no crontab entry, no
# launchd job, and its log had not been written since 2026-09-09. The only
# thing that could restart a dead command center was never running.
#
# This script installs that schedule, and the deploy calls it (atomic-deploy.sh
# Phase 5), so every box that takes an update gets the watchdog wired up
# without anyone remembering to do it.
#
# WHAT IT INSTALLS
#   macOS   ~/Library/LaunchAgents/com.blackceo.watchdog-cc.plist
#           StartInterval 300, logs to ~/Library/Logs/openclaw/watchdog-cc.log
#   Linux   a crontab block, */5, guarded by BEGIN/END marker comments, logging
#           to ~/.openclaw/logs/watchdog-cc.log
#   Docker  (--container NAME, run on the HOST as root) a crontab block in the
#           host's crontab, one per container, that runs the container's own
#           watchdog-cc.sh through `docker exec -u node`. A Contabo container
#           has no crontab and no cron daemon, and running the plain Linux mode
#           on the host would watch the host's port 4000, outside the container
#           where pm2 lives. The host needs no checkout:
#             docker exec NAME cat /home/node/.openclaw/command-center/scripts/install-watchdog-cc.sh \
#               | bash -s -- --container NAME
#
# Inside a container with no crontab, install and --check succeed when
# watchdog-cc.sh has ticked in the last 15 minutes (its heartbeat,
# .cc-state/watchdog-last-run): the host schedules it, and nothing here can.
#
# Both carry WATCHDOG_SELF_HEAL=1 so the repairs watchdog-cc.sh already bounds
# are switched on. This script NEVER changes watchdog-cc.sh's repair logic; it
# only decides when it runs and with which environment.
#
# USAGE
#   bash scripts/install-watchdog-cc.sh [--port 4000] [--pm2-app NAME]
#   bash scripts/install-watchdog-cc.sh --check      # report, write nothing
#   bash scripts/install-watchdog-cc.sh --uninstall  # remove ONLY what this wrote
#   bash install-watchdog-cc.sh --container NAME [--container-home DIR] [--log FILE] [--check|--uninstall]
#
# EXIT CODES
#   0  installed / already installed correctly / --check found it / uninstalled
#   1  --check found nothing installed, or an install step failed
#   2  usage error
#
# IDEMPOTENT: a second run replaces the artifact in place. It never appends a
# second crontab line, and it preserves every foreign crontab line byte for byte.
#
# RUN FROM INSIDE THE JOB IT INSTALLS (macOS): the watchdog's own rebuild runs
# atomic-deploy.sh, which runs this. launchd ends EVERY process of a job on
# bootout, so unloading the watchdog there killed the deploy and this script
# before the new plist was loaded, and the box was left with no watchdog. In
# that case this process never unloads the job: an unchanged, loaded plist needs
# no reload, and a changed one is reloaded by a one-shot launchd job of its own
# (--reload-when-idle, internal) once the watchdog's current run has ended.
# crontab has no such problem: writing it does not touch the running job.
#
# TEST HOOKS (never used in production): WATCHDOG_INSTALL_PLATFORM forces the
# darwin/linux branch, so both paths can be proved on one machine.
# WATCHDOG_INSTALL_NO_LAUNCHCTL=1, set only by tests/setup/no-real-launchctl.*,
# skips every launchctl call and prints each one it skipped: launchd loads into
# gui/<uid> whatever HOME says, so a test would replace the live job of the Mac
# it runs on. NODE_TEST_CONTEXT, which only Node's own test runner sets, does the
# same for a new test that forgot that setup. With neither set, nothing changes.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WATCHDOG_SCRIPT="${SCRIPT_DIR}/watchdog-cc.sh"

LABEL="com.blackceo.watchdog-cc"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
MAC_LOG_DIR="${HOME}/Library/Logs/openclaw"
MAC_LOG="${MAC_LOG_DIR}/watchdog-cc.log"
LINUX_LOG_DIR="${HOME}/.openclaw/logs"
LINUX_LOG="${LINUX_LOG_DIR}/watchdog-cc.log"
INTERVAL_SECONDS=300
# The one-shot reload. Its label must not contain LABEL: _mac_loaded greps for it.
# Its plist stays on disk for as long as a reload is still owed.
RELOAD_LABEL="com.blackceo.reload-watchdog-cc"
RELOAD_PLIST="${MAC_LOG_DIR}/${RELOAD_LABEL}.plist"

# The crontab block is delimited so a re-run replaces exactly these lines and
# nothing else. Anything outside the markers is copied through untouched.
# --container adds the container name, so each container on a host has its own
# block; a block written by hand with the same "# BEGIN ... <name> (" prefix is
# replaced, never duplicated.
MARKER_KEY="# BEGIN blackceo watchdog-cc"
MARKER_END="# END blackceo watchdog-cc"

PORT="4000"
PM2_APP=""
PUBLIC_URL=""
APP_DIR=""
MODE="install"
CONTAINER=""
CONTAINER_HOME="/home/node/.openclaw"
HOST_LOG=""

_log()  { printf '[install-watchdog-cc] %s\n' "$*" >&2; }
_ok()   { printf '[install-watchdog-cc OK] %s\n' "$*" >&2; }
_warn() { printf '[install-watchdog-cc WARN] %s\n' "$*" >&2; }
_err()  { printf '[install-watchdog-cc ERROR] %s\n' "$*" >&2; }

# TEST HOOK (see the header). fd 3, because the callers send launchctl's own
# output to /dev/null; non-zero, because nothing was loaded.
if [[ -n "${WATCHDOG_INSTALL_NO_LAUNCHCTL:-}${NODE_TEST_CONTEXT:-}" ]]; then
  exec 3>&2
  launchctl() { printf '[install-watchdog-cc] TEST HOOK: SKIPPED launchctl %s\n' "$*" >&3; return 1; }
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)      PORT="${2:?--port requires a value}"; shift 2 ;;
    --pm2-app)   PM2_APP="${2:?--pm2-app requires a value}"; shift 2 ;;
    --public-url) PUBLIC_URL="${2:?--public-url requires a value}"; shift 2 ;;
    --app-dir)   APP_DIR="${2:?--app-dir requires a value}"; shift 2 ;;
    --container) CONTAINER="${2:?--container requires a value}"; shift 2 ;;
    --container-home) CONTAINER_HOME="${2:?--container-home requires a value}"; shift 2 ;;
    --log)       HOST_LOG="${2:?--log requires a value}"; shift 2 ;;
    --check)     MODE="check"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --reload-when-idle) MODE="reload"; shift ;;
    -h|--help)   sed -n '2,40p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *)           _err "unknown argument: $1"; exit 2 ;;
  esac
done

# CC_PUBLIC_URL: without it cc-health-check.sh reports row 27 UNKNOWN and the
# watchdog never acts (measured on the operator Mac 2026-09-17). Take it from
# --public-url, else from the app's own env file under --app-dir. Never printed.
if [[ -n "$CONTAINER" ]]; then
  MARKER_KEY="${MARKER_KEY} ${CONTAINER}"
  MARKER_END="${MARKER_END} ${CONTAINER}"
fi
MARKER_BEGIN="${MARKER_KEY} (managed by scripts/install-watchdog-cc.sh — do not edit)"

# watchdog-cc.sh stamps this on every tick (WATCHDOG_STATE_DIR is its own knob).
HEARTBEAT="${WATCHDOG_STATE_DIR:-${APP_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}/.cc-state}/watchdog-last-run"

if [[ -z "$PUBLIC_URL" && -n "$APP_DIR" && -z "$CONTAINER" ]]; then
  for _envf in "${APP_DIR}/.env.local" "${APP_DIR}/.env"; do
    if [[ -f "$_envf" ]]; then
      PUBLIC_URL="$(grep -E '^CC_PUBLIC_URL=' "$_envf" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"' ' || true)"
      [[ -n "$PUBLIC_URL" ]] && break
    fi
  done
  unset _envf
fi

PLATFORM="${WATCHDOG_INSTALL_PLATFORM:-$(uname -s)}"
[[ -n "$CONTAINER" ]] && PLATFORM="docker"
case "$PLATFORM" in
  docker) ;;
  [Dd]arwin) PLATFORM="darwin" ;;
  [Ll]inux)  PLATFORM="linux" ;;
  *) _err "unsupported platform '${PLATFORM}' — install a */5 schedule for ${WATCHDOG_SCRIPT} by hand."; exit 2 ;;
esac

if [[ "$MODE" != "uninstall" && -z "$CONTAINER" && ! -f "$WATCHDOG_SCRIPT" ]]; then
  _err "watchdog-cc.sh not found at ${WATCHDOG_SCRIPT} — nothing to schedule."
  exit 1
fi

# RUNTIME_PATH: launchd and cron both start jobs with a minimal PATH
# (/usr/bin:/bin:/usr/sbin:/sbin). On a box whose pm2 lives under ~/.npm-global
# that PATH misses pm2 entirely, so watchdog-cc.sh's scheduler self-heal takes
# its "pm2 not on PATH" branch on boxes where pm2 IS installed — the restart
# path is dead. Derive the real PATH here, at install time, from THIS box's own
# layout; never hardcode one machine's directories.
_pm2_dir=""
if _pm2_bin="$(command -v pm2 2>/dev/null)"; then
  _pm2_dir="$(cd "$(dirname "$_pm2_bin")" 2>/dev/null && pwd)" || _pm2_dir=""
fi
_npm_prefix_bin=""
_npm_prefix="$(npm prefix -g 2>/dev/null || true)"
[[ -n "$_npm_prefix" ]] && _npm_prefix_bin="${_npm_prefix}/bin"
RUNTIME_PATH=""
for _p in "$_pm2_dir" "$_npm_prefix_bin" /opt/homebrew/bin /usr/local/bin /usr/bin /bin /usr/sbin /sbin; do
  [[ -n "$_p" ]] || continue
  case ":${RUNTIME_PATH}:" in *":${_p}:"*) continue ;; esac
  RUNTIME_PATH="${RUNTIME_PATH:+${RUNTIME_PATH}:}${_p}"
done
unset _pm2_dir _pm2_bin _npm_prefix _npm_prefix_bin _p

###############################################################################
# macOS — launchd user agent
###############################################################################
_mac_write_plist() {
  mkdir -p "${HOME}/Library/LaunchAgents" "$MAC_LOG_DIR" 2>/dev/null || true
  # WATCHDOG_CC_APP_NAMES is only pinned when a name was passed. Left unset,
  # watchdog-cc.sh applies its own allowlist, which is the safer default: this
  # script must never narrow the set of names the watchdog may repair by guessing.
  local app_names_entry=""
  if [[ -n "$PM2_APP" ]]; then
    app_names_entry="        <key>WATCHDOG_CC_APP_NAMES</key>
        <string>${PM2_APP}</string>
"
  fi
  local public_url_entry=""
  if [[ -n "$PUBLIC_URL" ]]; then
    local _pub_xml="${PUBLIC_URL//&/&amp;}"
    public_url_entry="        <key>CC_PUBLIC_URL</key>
        <string>${_pub_xml}</string>
"
  fi
  cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${WATCHDOG_SCRIPT}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${RUNTIME_PATH}</string>
        <key>WATCHDOG_SELF_HEAL</key>
        <string>1</string>
        <key>WATCHDOG_PORT</key>
        <string>${PORT}</string>
${app_names_entry}${public_url_entry}    </dict>
    <key>StartInterval</key>
    <integer>${INTERVAL_SECONDS}</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${MAC_LOG}</string>
    <key>StandardErrorPath</key>
    <string>${MAC_LOG}</string>
</dict>
</plist>
PLIST
}

# The pid launchd reports for a loaded label; nothing when it is not running.
_job_pid() { launchctl print "gui/$(id -u)/$1" 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3; exit }'; }

_mac_loaded() {
  launchctl print "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || launchctl list 2>/dev/null | grep "${LABEL}" >/dev/null
}

# Does this process belong to the watchdog job? Any one sign is enough: launchd's
# name for the job in the environment, the job's own pid among this process's
# ancestors, or an ancestor started the way the plist starts it. The name alone
# would not do: on current macOS XPC_SERVICE_NAME reads 0 in the scripts a job
# starts (measured 2026-12-23 on Darwin 27.2).
_in_own_job() {
  [[ "${XPC_SERVICE_NAME:-}" == "$LABEL" ]] && return 0
  local job pid=$$
  job="$(_job_pid "$LABEL")"
  while [[ "${pid:-0}" -gt 1 ]]; do
    [[ "$pid" == "$job" ]] && return 0
    [[ "$(ps -ww -o args= -p "$pid" 2>/dev/null)" == "/bin/bash /"*"/watchdog-cc.sh" ]] && return 0
    pid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
  done
  return 1
}

_mac_reload() {
  local uid rc=0 tries=1; uid="$(id -u)"
  # bootout first so a re-run REPLACES the running agent instead of leaving the
  # previous definition loaded. A missing agent makes bootout fail; that is the
  # expected first-install case and is not an error.
  launchctl bootout "gui/${uid}/${LABEL}" >/dev/null 2>&1 || rc=$?
  # A job that was just booted out can still be leaving (36 = "Operation now in
  # progress"), and until it is gone bootstrap answers "Input/output error".
  [[ $rc -eq 0 || $rc -eq 36 ]] && tries=10
  while :; do
    if launchctl bootstrap "gui/${uid}" "$PLIST_PATH" >/dev/null 2>&1; then
      _ok "loaded ${LABEL} (launchctl bootstrap gui/${uid})"
      return 0
    fi
    tries=$((tries - 1))
    [[ $tries -gt 0 ]] || break
    sleep 1
  done
  # Older macOS, or a session without a bootstrap domain: the legacy verbs.
  launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  # launchctl load exits 0 even when it loaded nothing, so look.
  if launchctl load -w "$PLIST_PATH" >/dev/null 2>&1 && _mac_loaded; then
    _ok "loaded ${LABEL} (launchctl load -w)"
    return 0
  fi
  _warn "the plist is written at ${PLIST_PATH} but launchctl would not load it (this is normal over a headless ssh session). Load it from a desktop session with: launchctl load -w ${PLIST_PATH}"
  return 1
}

# Called only from inside the watchdog job, so nothing here may boot anything out.
_mac_defer_reload() {
  if [[ -n "$(_job_pid "$RELOAD_LABEL")" ]]; then
    _ok "a reload of ${LABEL} is already waiting for the watchdog's current run to end; it will load the plist just written"
    return 0
  fi
  cat > "$RELOAD_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${RELOAD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${SCRIPT_DIR}/install-watchdog-cc.sh</string>
        <string>--reload-when-idle</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${MAC_LOG}</string>
    <key>StandardErrorPath</key>
    <string>${MAC_LOG}</string>
</dict>
</plist>
PLIST
  # kickstart: an earlier one-shot that ended without removing itself is still loaded.
  if launchctl bootstrap "gui/$(id -u)" "$RELOAD_PLIST" >/dev/null 2>&1 \
     || launchctl kickstart "gui/$(id -u)/${RELOAD_LABEL}" >/dev/null 2>&1; then
    _ok "this runs inside ${LABEL}, so it is not unloaded here: ${RELOAD_LABEL} loads the new schedule when the watchdog's current run ends"
    return 0
  fi
  _warn "the new schedule is written at ${PLIST_PATH} but is NOT ACTIVE yet: this runs inside ${LABEL}, which it must not unload, and launchctl would not start ${RELOAD_LABEL} to do it. The job loaded now keeps running as it is. The new schedule loads at the next login, or run this script again from a terminal."
  return 1
}

# The one-shot's own run: a launchd job of its own, so unloading the watchdog cannot end it.
_mac_reload_when_idle() {
  local i
  for ((i = 0; i < 900; i++)); do
    [[ -n "$(_job_pid "$LABEL")" ]] || break
    sleep 2
  done
  if ((i == 900)); then
    _warn "the watchdog's current run did not end in 30 minutes. The old schedule stays loaded; the one in ${PLIST_PATH} is NOT ACTIVE yet and loads at the next install or login."
  else
    for ((i = 0; i < 10; i++)); do
      _mac_reload && _mac_loaded && { rm -f "$RELOAD_PLIST"; break; }
      sleep 5
    done
  fi
  launchctl bootout "gui/$(id -u)/${RELOAD_LABEL}" >/dev/null 2>&1 # last: this ends the process running it
}

_mac_install() {
  local old; old="$(cat "$PLIST_PATH" 2>/dev/null)"
  _mac_write_plist || { _err "could not write ${PLIST_PATH}"; return 1; }
  _ok "wrote ${PLIST_PATH} — runs ${WATCHDOG_SCRIPT} every ${INTERVAL_SECONDS}s with WATCHDOG_SELF_HEAL=1, WATCHDOG_PORT=${PORT}${PM2_APP:+, WATCHDOG_CC_APP_NAMES=${PM2_APP}}, CC_PUBLIC_URL=$([[ -n "$PUBLIC_URL" ]] && echo set || echo 'NOT SET (health rows needing the public URL will read UNKNOWN)')"
  _log "log: ${MAC_LOG}"
  if ! _in_own_job; then
    _mac_reload && rm -f "$RELOAD_PLIST"
    return
  fi
  if [[ "$old" == "$(cat "$PLIST_PATH")" && ! -e "$RELOAD_PLIST" ]] && _mac_loaded; then
    _ok "${LABEL} is already loaded with this plist: nothing to reload"
    return 0
  fi
  _mac_defer_reload
}

_mac_check() {
  if [[ ! -f "$PLIST_PATH" ]]; then
    _log "NOT INSTALLED: no ${PLIST_PATH}"
    return 1
  fi
  _ok "INSTALLED: ${PLIST_PATH}"
  _log "  runs:     $(grep -A1 'watchdog-cc.sh' "$PLIST_PATH" | head -1 | sed 's/.*<string>\(.*\)<\/string>.*/\1/')"
  _log "  interval: $(grep -A1 'StartInterval' "$PLIST_PATH" | grep integer | sed 's/.*<integer>\(.*\)<\/integer>.*/\1/')s"
  _log "  self-heal: $(grep -A1 'WATCHDOG_SELF_HEAL' "$PLIST_PATH" | grep string | sed 's/.*<string>\(.*\)<\/string>.*/\1/')"
  _log "  port:      $(grep -A1 'WATCHDOG_PORT' "$PLIST_PATH" | grep string | sed 's/.*<string>\(.*\)<\/string>.*/\1/')"
  if grep -q 'WATCHDOG_CC_APP_NAMES' "$PLIST_PATH"; then
    _log "  pm2 apps:  $(grep -A1 'WATCHDOG_CC_APP_NAMES' "$PLIST_PATH" | grep string | sed 's/.*<string>\(.*\)<\/string>.*/\1/')"
  else
    _log "  pm2 apps:  (watchdog-cc.sh default allowlist)"
  fi
  _log "  log:       ${MAC_LOG}"
  if _mac_loaded; then
    _log "  launchd:   loaded"
  else
    _log "  launchd:   NOT loaded (the plist exists; load it with launchctl load -w ${PLIST_PATH})"
  fi
  return 0
}

_mac_uninstall() {
  launchctl bootout "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
  launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  if [[ -f "$PLIST_PATH" ]]; then
    rm -f "$PLIST_PATH" && _ok "removed ${PLIST_PATH}"
  else
    _log "nothing to remove: no ${PLIST_PATH}"
  fi
  return 0
}

###############################################################################
# Linux — crontab block
###############################################################################
_cron_line() {
  local envs="PATH='${RUNTIME_PATH}' WATCHDOG_SELF_HEAL=1 WATCHDOG_PORT=${PORT}"
  [[ -n "$PM2_APP" ]] && envs="${envs} WATCHDOG_CC_APP_NAMES=${PM2_APP}"
  [[ -n "$PUBLIC_URL" ]] && envs="${envs} CC_PUBLIC_URL='${PUBLIC_URL//\'/}'"
  printf '*/5 * * * * %s bash %s >> %s 2>&1' "$envs" "$WATCHDOG_SCRIPT" "$LINUX_LOG"
}

_read_crontab() { crontab -l 2>/dev/null || true; }

# Everything EXCEPT this script's block, byte for byte.
_strip_block() {
  awk -v k="$MARKER_KEY" -v e="$MARKER_END" '
    $0 == k || index($0, k " (") == 1 { skip = 1; next }
    skip == 1 && $0 == e { skip = 0; next }
    skip != 1 { print }
  '
}

# This script's block alone, without its markers.
_block_lines() {
  awk -v k="$MARKER_KEY" -v e="$MARKER_END" '
    $0 == k || index($0, k " (") == 1 { inside = 1; next }
    inside == 1 && $0 == e { inside = 0; next }
    inside == 1 { print }
  '
}

_has_block() { _read_crontab | awk -v k="$MARKER_KEY" '$0 == k || index($0, k " (") == 1 { f = 1 } END { exit !f }'; }

# In a container with no crontab, the host schedules the watchdog: proof is a
# tick in the last 15 minutes (three */5 slots).
_host_scheduled() {
  if [[ -f "$HEARTBEAT" ]] && [[ -n "$(find "$HEARTBEAT" -mmin -15 2>/dev/null)" ]]; then
    _ok "INSTALLED: scheduled outside this container — watchdog-cc.sh last ran $(cut -c1-200 "$HEARTBEAT" 2>/dev/null)"
    return 0
  fi
  _log "NOT INSTALLED: no crontab in this container and no watchdog tick in the last 15 minutes (${HEARTBEAT})."
  _log "  Schedule it from the host, as root: docker exec <container> cat ${SCRIPT_DIR}/install-watchdog-cc.sh | bash -s -- --container <container>"
  return 1
}

_write_crontab() {  # reads the full desired crontab on stdin
  local body; body="$(cat)"
  if [[ -z "${body//[[:space:]]/}" ]]; then
    crontab -r >/dev/null 2>&1 || true
    return 0
  fi
  printf '%s\n' "$body" | crontab -
}

_linux_install() {
  command -v crontab >/dev/null 2>&1 || { _host_scheduled; return; }
  mkdir -p "$LINUX_LOG_DIR" 2>/dev/null || true
  local kept; kept="$(_read_crontab | _strip_block)"
  local desired
  desired="$(printf '%s\n%s\n%s\n%s' "$kept" "$MARKER_BEGIN" "$(_cron_line)" "$MARKER_END")"
  # Drop the leading blank line a previously-empty crontab would introduce.
  desired="$(printf '%s\n' "$desired" | awk 'NR==1 && $0=="" {next} {print}')"
  if printf '%s' "$desired" | _write_crontab; then
    _ok "installed the crontab block: */5 * * * * ${WATCHDOG_SCRIPT} (WATCHDOG_SELF_HEAL=1, WATCHDOG_PORT=${PORT}${PM2_APP:+, WATCHDOG_CC_APP_NAMES=${PM2_APP}})"
    _log "log: ${LINUX_LOG}"
    return 0
  fi
  _err "crontab write failed — install the schedule by hand: $(_cron_line)"
  return 1
}

_linux_check() {
  command -v crontab >/dev/null 2>&1 || { _host_scheduled; return; }
  if ! _has_block; then
    _log "NOT INSTALLED: no watchdog-cc block in this user's crontab"
    return 1
  fi
  _ok "INSTALLED: crontab block for ${LABEL}${CONTAINER:+ (container ${CONTAINER})}"
  _read_crontab | _block_lines | sed 's/^/[install-watchdog-cc]   /' >&2
  [[ -z "$CONTAINER" ]] && _log "  log: ${LINUX_LOG}"
  return 0
}

_linux_uninstall() {
  local current; current="$(_read_crontab)"
  if ! _has_block; then
    _log "nothing to remove: no watchdog-cc block in this user's crontab"
    return 0
  fi
  if printf '%s' "$(printf '%s\n' "$current" | _strip_block)" | _write_crontab; then
    _ok "removed the watchdog-cc crontab block; every other crontab line is untouched"
    return 0
  fi
  _err "crontab write failed — the block is still installed"
  return 1
}

###############################################################################
# Docker host — one crontab block per container, run through docker exec
###############################################################################
_docker_cron_line() {
  local envs="-e PATH=${CONTAINER_HOME}/npm-global/bin:${CONTAINER_HOME}/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  envs="${envs} -e PM2_HOME=${CONTAINER_HOME}/.pm2 -e WATCHDOG_SELF_HEAL=1 -e WATCHDOG_PORT=${PORT}"
  envs="${envs} -e WATCHDOG_SCHEDULED_BY=host-cron:${CONTAINER}"
  [[ -n "$PM2_APP" ]] && envs="${envs} -e WATCHDOG_CC_APP_NAMES=${PM2_APP}"
  printf '*/5 * * * * docker exec -u node %s %s bash %s >> %s 2>&1' \
    "$envs" "$CONTAINER" "${APP_DIR:-${CONTAINER_HOME}/command-center}/scripts/watchdog-cc.sh" "$HOST_LOG"
}

_docker_install() {
  command -v docker >/dev/null 2>&1 || { _err "--container needs docker on this host"; return 1; }
  command -v crontab >/dev/null 2>&1 || { _err "--container needs crontab on this host"; return 1; }
  local script="${APP_DIR:-${CONTAINER_HOME}/command-center}/scripts/watchdog-cc.sh"
  if ! docker exec -u node "$CONTAINER" test -f "$script" >/dev/null 2>&1; then
    _err "container ${CONTAINER}: no ${script} (is the container running, and is the Command Center installed there?)"
    return 1
  fi
  if [[ -z "$HOST_LOG" ]]; then
    # The host side of the container's openclaw volume, so the log is readable
    # from inside the container too; /var/log when that volume is not a mount.
    local src
    src="$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"${CONTAINER_HOME}\"}}{{.Source}}{{end}}{{end}}" "$CONTAINER" 2>/dev/null)"
    HOST_LOG="${src:+${src}/logs/watchdog-cc.log}"
    HOST_LOG="${HOST_LOG:-/var/log/watchdog-cc.${CONTAINER}.log}"
  fi
  mkdir -p "$(dirname "$HOST_LOG")" 2>/dev/null || true
  local kept; kept="$(_read_crontab | _strip_block)"
  local desired
  desired="$(printf '%s\n%s\n%s\n%s' "$kept" "$MARKER_BEGIN" "$(_docker_cron_line)" "$MARKER_END")"
  desired="$(printf '%s\n' "$desired" | awk 'NR==1 && $0=="" {next} {print}')"
  if printf '%s' "$desired" | _write_crontab; then
    _ok "installed the host crontab block for container ${CONTAINER}: */5 docker exec ... ${script} (WATCHDOG_SELF_HEAL=1, WATCHDOG_PORT=${PORT})"
    _log "log: ${HOST_LOG}"
    return 0
  fi
  _err "crontab write failed — install the schedule by hand: $(_docker_cron_line)"
  return 1
}

###############################################################################
# Dispatch
###############################################################################
case "${PLATFORM}:${MODE}" in
  docker:install)   _docker_install ;;
  docker:check)     _linux_check ;;
  docker:uninstall) _linux_uninstall ;;
  darwin:install)   _mac_install ;;
  darwin:check)     _mac_check ;;
  darwin:uninstall) _mac_uninstall ;;
  darwin:reload)    _mac_reload_when_idle ;;
  linux:install)    _linux_install ;;
  linux:check)      _linux_check ;;
  linux:uninstall)  _linux_uninstall ;;
esac
exit $?
