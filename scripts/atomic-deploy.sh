#!/usr/bin/env bash
# scripts/atomic-deploy.sh — B.2 Atomic Self-Verifying Deploy + Auto-Rollback
#
# PRD Addendum B, item B.2 (P0)
#
# USAGE
# -----
#   bash scripts/atomic-deploy.sh [OPTIONS]
#
# OPTIONS
#   --app-dir DIR        Canonical install directory (default: ~/projects/mission-control)
#   --pm2-app NAME       Canonical pm2 app name (default: mission-control)
#   --port PORT          Port the CC listens on (default: 4000)
#   --db-path PATH       Explicit path to mission-control.db (default: resolve from pm2/env)
#   --disk-path PATH     Filesystem path to check disk headroom on (default: $APP_DIR)
#   --disk-min-gb N      Minimum free GB required before build (default: 5)
#   --health-retries N   Number of times to retry after exit-3 UNKNOWN from health check (default: 36)
#   --health-retry-wait  Seconds to wait between exit-3 retries (default: 15)
#   --canonical-dir DIR  Pass-through to cc-health-check.sh --canonical-dir (default: the app dir)
#   --public-url URL     Pass-through to cc-health-check.sh --public-url
#   --revision SHA       Verified commit used for candidate preparation (default: HEAD)
#   --db-backup          MANUAL OPT-IN: make ONE database snapshot before the build (SQLite
#                        online backup, verified). Off by default: a deploy makes NO database
#                        copy unless a person types this flag (or sets CC_DB_BACKUP=1 by hand).
#                        Nothing in this repo passes the flag or sets the variable.
#
# ENVIRONMENT OVERRIDES
#   CC_DB_BACKUP=1        Same as --db-backup. Set by a person only; no script may set it.
#   CC_HEALTH_CHECK_PATH  Override the path to cc-health-check.sh (used by fixture harnesses)
#
# EXIT CODES
#   0 — deploy succeeded; server is green on the new build
#   1 — deploy failed; server was rolled back to prior build (health check confirmed rollback green)
#   2 — pre-flight failure (disk, backup, or build error) — rollback NOT needed, old build untouched
#   3 — UNKNOWN / indeterminate — health check returned 3 after all retries; deploy NOT rolled back
#       (the box is in an unknown state; operator must investigate)
#
# PHASE 5 SELF-MAINTENANCE (best-effort, never changes the deploy's exit code)
#   Every green deploy also (a) installs + pins pm2-logrotate so pm2 logs cannot
#   fill the disk, and (b) installs the */5 schedule for scripts/watchdog-cc.sh
#   via scripts/install-watchdog-cc.sh with WATCHDOG_SELF_HEAL=1. Until this
#   existed, the box watchdog documented a crontab schedule that nothing in the
#   repo ever installed, so on a box where the CC stopped answering there was
#   no out-of-process repair at all. Both steps are idempotent.
#
# INVARIANTS (from B.2 spec)
#   Never partial     — the live .next is replaced by a single atomic rename/move
#   Never unverified  — every deploy is followed by cc-health-check.sh
#   Never silent fail — a non-green result always produces a loud receipt with health-check JSON
#   Never disk-blind  — 5 GB disk gate runs before any build artifacts are written
#   Rollback verified — the rollback itself is health-checked before the script exits
#   Never rollback 3  — exit 3 (UNKNOWN/transient) triggers retry, never rollback
#
# REQUIRES: bash 4+, pm2, npm, python3, curl, df
#           (no sqlite3 CLI: the pre-deploy DB snapshot uses Python's stdlib
#            sqlite3 ONLINE BACKUP API — the Linux/VPS container ships python3
#            but NOT the sqlite3 command-line binary. The interpreter is probed
#            for sqlite3 + Connection.backup() before it is trusted; see
#            _cc_resolve_python. CC_PYTHON pins it. Needed ONLY with --db-backup.)
#           lsof is OPTIONAL: Phase 1d uses it to find who is bound to the
#           canonical port; without it, declared-port matching (pm2 jlist
#           args/env) still works.

set -uo pipefail

###############################################################################
# Bash 4+ guard
###############################################################################
if [[ "${BASH_VERSINFO[0]:-0}" -lt 4 ]]; then
  printf 'ERROR: atomic-deploy.sh requires bash 4+. macOS ships bash 3.2.\n' >&2
  printf 'Install: brew install bash, then invoke with /opt/homebrew/bin/bash\n' >&2
  exit 2
fi

###############################################################################
# Defaults
###############################################################################
APP_DIR="${CC_APP_DIR:-${HOME}/projects/command-center}"
# PM2_APP_NAME defaults to the FLEET-CANONICAL name (PORT-FIX-2). The old
# default resolved to "cc-prod"/"mission-control" — legacy aliases that this
# deploy would target with zero flags, silently restarting a NON-canonical
# process (or spawning a second CC) instead of the board. The canonical name is
# what ecosystem.config.cjs, the onboarding installer Phase 6, the watchdog, and
# every per-box dedup standardize on; a flag-less deploy must default to it.
if [[ -n "${CC_PM2_APP_NAME:-}" ]]; then
  PM2_APP_NAME="${CC_PM2_APP_NAME}"
else
  PM2_APP_NAME="blackceo-command-center"
fi
PORT="${CC_PORT:-4000}"
DB_PATH_OVERRIDE="${CC_DB_PATH:-}"
DISK_PATH_OVERRIDE="${CC_DISK_PATH:-}"
DISK_MIN_GB="${CC_DISK_MIN_GB:-5}"
# HEALTH_RETRIES default: measured evidence, not a guess. One client box needed
# ~530s of post-restart boot work (WAL replay / DB recovery) on a 319 MB
# mission-control.db before the health check went green — the old default
# (3 retries x (15s probe + 15s wait) = ~95s worst case) reported exit 3
# (UNKNOWN) on a deploy that had actually succeeded. A second client box is
# untested at 1.69 GB, >5x that box's size. 36 retries x (15s probe + 15s wait)
# = ~1080s (18 min), ~2x the one real measured data point, WITHOUT assuming
# boot time scales linearly with DB size (unproven, and a full 5.3x linear
# extrapolation would push this past 2800s). If a larger DB is measured and
# exceeds this window, raise it again from that new data point.
HEALTH_RETRIES="${CC_HEALTH_RETRIES:-36}"
HEALTH_RETRY_WAIT="${CC_HEALTH_RETRY_WAIT:-15}"
CANONICAL_DIR_OVERRIDE="${CC_CANONICAL_DIR:-}"
PUBLIC_URL_PROBE="${CC_PUBLIC_URL:-}"
DEPLOY_REVISION_INPUT="${CC_DEPLOY_REVISION:-HEAD}"
# Fixture harness override: if set, use this path for cc-health-check.sh instead of SCRIPT_DIR
HEALTH_CHECK_PATH_OVERRIDE="${CC_HEALTH_CHECK_PATH:-}"

###############################################################################
# Argument parsing
###############################################################################
APP_DIR_EXPLICIT=0   # PORT-FIX-2: set when --app-dir is passed on the CLI
# DB copies are MANUAL ONLY. Default 0 = no database copy is made. A person opts in
# with --db-backup or CC_DB_BACKUP=1; no script in this repo may do either.
DB_BACKUP_OPT_IN=0
[[ "${CC_DB_BACKUP:-}" == "1" ]] && DB_BACKUP_OPT_IN=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir)           APP_DIR="${2:?--app-dir requires a value}"; APP_DIR_EXPLICIT=1; shift 2 ;;
    --pm2-app)           PM2_APP_NAME="${2:?--pm2-app requires a value}"; shift 2 ;;
    --port)              PORT="${2:?--port requires a value}"; shift 2 ;;
    --db-path)           DB_PATH_OVERRIDE="${2:?--db-path requires a value}"; shift 2 ;;
    --disk-path)         DISK_PATH_OVERRIDE="${2:?--disk-path requires a value}"; shift 2 ;;
    --disk-min-gb)       DISK_MIN_GB="${2:?--disk-min-gb requires a value}"; shift 2 ;;
    --health-retries)    HEALTH_RETRIES="${2:?--health-retries requires a value}"; shift 2 ;;
    --health-retry-wait) HEALTH_RETRY_WAIT="${2:?--health-retry-wait requires a value}"; shift 2 ;;
    --canonical-dir)     CANONICAL_DIR_OVERRIDE="${2:?--canonical-dir requires a value}"; shift 2 ;;
    --public-url)        PUBLIC_URL_PROBE="${2:?--public-url requires a value}"; shift 2 ;;
    --db-backup)         DB_BACKUP_OPT_IN=1; shift ;;
    --revision)         DEPLOY_REVISION_INPUT="${2:?--revision requires a value}"; shift 2 ;;
    *) printf 'ERROR: Unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

###############################################################################
# Helpers
###############################################################################
BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'
CYAN=$'\033[36m'; RESET=$'\033[0m'

_ts()     { date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null; }
_log()    { printf '%s[atomic-deploy]%s %s\n' "${CYAN}" "${RESET}" "$*" >&2; }
_ok()     { printf '%s[atomic-deploy OK]%s %s\n' "${GREEN}" "${RESET}" "$*" >&2; }
_warn()   { printf '%s[atomic-deploy WARN]%s %s\n' "${YELLOW}" "${RESET}" "$*" >&2; }
_err()    { printf '%s[atomic-deploy ERROR]%s %s\n' "${RED}" "${RESET}" "$*" >&2; }
_banner() { printf '\n%s═══ %s ═══%s\n' "${BOLD}" "$*" "${RESET}" >&2; }

# Resolve the script's own directory so we can call cc-health-check.sh portably
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ── ISSUE-09: pin the node this deploy uses ──────────────────────────────────
# The native gate below already takes CCBI_NODE_BIN, but nothing ever set it,
# so it fell through to `command -v node`: the DEPLOY SHELL's node, not the one
# pm2 will exec. A gate that loads better-sqlite3 under a different ABI than
# the runtime proves nothing about the runtime, which is how the
# NODE_MODULE_VERSION crash loop survived every deploy meant to catch it.
#
# scripts/lib/node-runtime.sh is the single place that decides which node the
# Command Center uses. It resolves for CONSISTENCY, not by version: the node
# recorded in the served artifact's manifest, then the node the live pm2
# process runs on, before any pin or PATH. Resolving it here and exporting it
# means the gates, `npm ci`, `npm run build`, every `npm rebuild` and the
# server's own exec all agree, and the manifest lib/build-inventory.sh writes
# records THIS node's path and module ABI, so the next update reuses the same
# binary and cc-start.sh can check the artifact against the runtime.
#
# Non-fatal on failure: an older checkout may not carry the resolver, and this
# script must stay able to deploy it. The fallback is the previous behaviour
# (the deploy shell's node), announced loudly rather than assumed.
if [[ -f "${SCRIPT_DIR}/lib/node-runtime.sh" ]]; then
  if _cc_node_resolved="$(bash "${SCRIPT_DIR}/lib/node-runtime.sh")"; then
    CC_NODE_BIN="$_cc_node_resolved"
    export CC_NODE_BIN
  else
    _warn "lib/node-runtime.sh could not resolve any usable node (see above)."
    _warn "Falling back to the deploy shell's own node. The build and the server may disagree on native ABI."
  fi
else
  _warn "lib/node-runtime.sh not found beside atomic-deploy.sh; using the deploy shell's own node."
fi
CC_NODE_BIN="${CC_NODE_BIN:-$(command -v node 2>/dev/null || printf 'node')}"
CC_NODE_DIR="$(dirname "$CC_NODE_BIN")"
# Feed the existing native-module gate hook, so it stops falling through to
# `command -v node`.
export CCBI_NODE_BIN="${CCBI_NODE_BIN:-$CC_NODE_BIN}"
# Put the runtime directory first ONLY when PATH would otherwise resolve a
# DIFFERENT node, which is the only case where the prepend changes anything.
#
# An unconditional prepend is too blunt and was measured to break things. That
# directory holds an `npm` as well as a `node`, so pushing it to the front also
# overrides whatever npm PATH deliberately pointed at. The B.2 atomic-deploy
# fixtures put a stub npm on PATH (their staged `npm ci` fabricates a fake
# better-sqlite3 rather than installing anything); an unconditional prepend
# shadowed that stub with the runner's real npm, the staging directory got no
# node_modules, and ten deploy tests failed on a promotion step that had nothing
# to do with this change. It passed locally only because this machine's node
# directory happens to contain no npm, so nothing was shadowed.
#
# When the resolved node is already the one PATH finds, PATH is correct as it
# stands and rewriting it can only do harm.
_cc_path_node="$(command -v node 2>/dev/null || printf '')"
if [[ "$_cc_path_node" != "$CC_NODE_BIN" ]]; then
  export PATH="${CC_NODE_DIR}:${PATH}"
  _log "  PATH now leads with ${CC_NODE_DIR} (it previously resolved node to ${_cc_path_node:-<none>})."
fi
_log "Node runtime for this deploy: ${CC_NODE_BIN} ($("$CC_NODE_BIN" --version 2>/dev/null || echo 'version unreadable'), module ABI $("$CC_NODE_BIN" -p process.versions.modules 2>/dev/null || echo unknown))"

# Backup retention + disk pre-check (OPENCLAW-BACKUP-RETENTION-V1). Always
# ships beside this script. If a checkout somehow lacks it, define no-ops so a
# deploy is never blocked by a missing helper — but say so loudly, because a
# run without pruning is exactly how backups accumulated in the first place.
if [[ -f "${SCRIPT_DIR}/lib/backup-retention.sh" ]]; then
  # shellcheck source=lib/backup-retention.sh
  source "${SCRIPT_DIR}/lib/backup-retention.sh"
else
  _warn "lib/backup-retention.sh not found beside atomic-deploy.sh — backups will NOT be pruned this run."
  oc_backup_size_kb() { echo 0; }
  oc_backup_precheck_disk() { return 0; }
  oc_backup_prune() { return 0; }
fi

# pm2 log rotation (Phase 5). Same posture as backup retention above: always
# ships beside this script, and a checkout without it degrades to a no-op with
# a loud warning rather than failing a deploy over log hygiene.
if [[ -f "${SCRIPT_DIR}/lib/pm2-logrotate.sh" ]]; then
  # shellcheck source=lib/pm2-logrotate.sh
  source "${SCRIPT_DIR}/lib/pm2-logrotate.sh"
else
  _warn "lib/pm2-logrotate.sh not found beside atomic-deploy.sh — pm2 logs will NOT be rotated on this box."
  oc_ensure_pm2_logrotate() { return 0; }
fi

# CC_HEALTH_CHECK_PATH env var allows fixture harnesses to inject a stub
# without needing to copy files into SCRIPT_DIR.
if [[ -n "$HEALTH_CHECK_PATH_OVERRIDE" ]]; then
  HEALTH_CHECK="$HEALTH_CHECK_PATH_OVERRIDE"
else
  HEALTH_CHECK="${SCRIPT_DIR}/cc-health-check.sh"
fi

if [[ ! -f "$HEALTH_CHECK" ]]; then
  _err "cc-health-check.sh not found at: $HEALTH_CHECK"
  _err "B.1 must be on main and merged before atomic-deploy.sh can run."
  exit 2
fi

###############################################################################
# Disk free check (portable: handles both Linux and macOS df output)
###############################################################################
_free_gb() {
  local path="$1"
  # df -k gives 1K blocks; $4 is Available on both Linux and macOS
  local kb
  kb=$(df -k "$path" 2>/dev/null | awk 'NR==2 {print $4}') || true
  if [[ -z "$kb" || ! "$kb" =~ ^[0-9]+$ ]]; then
    echo "0"
    return
  fi
  # Convert KB → GB with one decimal; print as float via awk then truncate to integer
  awk -v kb="$kb" 'BEGIN { printf "%d", kb / 1048576 }'
}

###############################################################################
# Disk cleanup
# Removes: old DB backups (*.backup.*), npm cache, Next.js temp/trace files,
# pm2 logs older than 7 days. Runs cleanup BEFORE re-checking disk.
###############################################################################
_disk_cleanup() {
  local dir="$1"
  _log "Running disk cleanup in ${dir} ..."

  # Old DB backups THIS SCRIPT created (mission-control.db.backup.autodeploy.<timestamp>).
  #
  # This used to be an unconditional `-delete` of EVERY mission-control.db.backup.*
  # — and it runs in phase 1a, BEFORE phase 1b writes this deploy's backup. So a
  # disk-pressured deploy destroyed the entire DB backup history, including the
  # last known-good one, and then took its own. That is the exact failure the
  # retention policy exists to prevent. Now it keeps the newest N (default 3,
  # OPENCLAW_BACKUP_KEEP) and prints every decision.
  #
  # BUG-2 FIX: the prefix is scoped to the ".autodeploy." marker this script's
  # OWN backup-creation code path stamps into the filename below (Phase 1b). A
  # bare "mission-control.db.backup." prefix also matches operator/human-made
  # backups (e.g. mission-control.db.backup.20260730-221422, which carries no
  # such marker) — this is exactly the defect that deleted three protected
  # historical backups on this box once. Never widen this back to the bare
  # pattern; retention must only ever prune what it itself created.
  oc_backup_prune "$dir" "mission-control.db.backup.autodeploy." ""

  # npm cache
  npm cache clean --force 2>/dev/null || true

  # Next.js trace and cache files
  rm -rf "${dir}/.next/trace" "${dir}/.next/cache" 2>/dev/null || true

  # pm2 logs older than 7 days
  find "${HOME}/.pm2/logs" -type f -name "*.log" -mtime +7 -delete 2>/dev/null || true

  # Stale .next.tmp build dirs left by interrupted prior deploys
  find "$dir" -maxdepth 1 -type d -name ".next.tmp.*" -mtime +1 -exec rm -rf {} + 2>/dev/null || true

  _log "Disk cleanup done."
}

###############################################################################
# Build cc-health-check.sh arguments from our own config
###############################################################################
_health_check_args() {
  local -a args=()
  args+=(--port "$PORT")
  # Trap-4: tell the health check WHICH app it is gating. Without this the pm2
  # topology check falls back to its default target name and can mistake a
  # co-resident demo/staging CC instance for a duplicate of this one — which
  # failed the gate and auto-rolled back a good deploy on a box that legitimately
  # runs several CC apps on different ports.
  # Version-skew guard: a cc-health-check.sh predating --app-name exits 2 on an
  # unknown flag, and exit 2 is treated as a definitive fail (→ rollback) at the
  # verdict loop below. Only pass the flag when the resolved health check
  # advertises it; otherwise fall back to the old, unscoped behaviour.
  if grep -q -- '--app-name' "$HEALTH_CHECK" 2>/dev/null; then
    args+=(--app-name "$PM2_APP_NAME")
  fi
  # Same version-skew guard: the green gate judges build/serve rows only.
  if grep -q -- '--deploy-gate' "$HEALTH_CHECK" 2>/dev/null; then
    args+=(--deploy-gate)
  fi
  args+=(--disk-min-gb 0.5)   # runtime threshold; B.4 build gate uses 5 GB (handled by us)
  args+=(--json-only)
  [[ -n "$DB_PATH_OVERRIDE" ]]    && args+=(--db-path "$DB_PATH_OVERRIDE")
  # Always name the app: update.sh runs this script from a temp copy of the
  # target's scripts/, so without it cc-health-check.sh looks for the app's
  # .env.local (tenant registry, public host) beside that copy, finds none,
  # probes 127.0.0.1, meets the tenant wall (403 unregistered_hostname) and
  # fails both the deploy and its rollback verification.
  args+=(--canonical-dir "${CANONICAL_DIR_OVERRIDE:-$APP_DIR}")
  [[ -n "$PUBLIC_URL_PROBE" ]]    && args+=(--public-url "$PUBLIC_URL_PROBE")
  printf '%s\n' "${args[@]}"
}

###############################################################################
# Run cc-health-check.sh, capture JSON, return its exit code
# Usage: _run_health_check <json_outvar>
# Sets the named variable to the JSON string.
# Returns the exit code of cc-health-check.sh (0, 1, 2, or 3).
###############################################################################
_run_health_check() {
  local outvar="$1"
  local json_tmp
  # Portable mktemp: GNU coreutils mktemp REQUIRES an XXXXXX template in the
  # trailing path component and fails closed without one ("too few X's in
  # template") on every Linux/VPS box; BSD/macOS is lenient, which is why the
  # old fixed-name form only broke on the container. The value is used purely as
  # an opaque temp path below (redirect target, cat, rm) — nothing depends on a
  # .json extension — so the suffix is dropped to stay portable across GNU/BSD.
  json_tmp=$(mktemp "${TMPDIR:-/tmp}/atomic-cc-health-XXXXXX")
  local hc_exit=0

  # Build args array from helper
  local -a hc_args=()
  while IFS= read -r a; do
    hc_args+=("$a")
  done < <(_health_check_args)

  /opt/homebrew/bin/bash "$HEALTH_CHECK" "${hc_args[@]}" > "$json_tmp" 2>/dev/null || hc_exit=$?

  # Fallback: if Homebrew bash not found, use system bash and let the script's own guard handle it
  if [[ $hc_exit -eq 127 ]]; then
    hc_exit=0
    bash "$HEALTH_CHECK" "${hc_args[@]}" > "$json_tmp" 2>/dev/null || hc_exit=$?
  fi

  local json_content
  json_content=$(cat "$json_tmp" 2>/dev/null || true)
  rm -f "$json_tmp"

  # Assign to caller's variable
  printf -v "$outvar" '%s' "$json_content"
  return "$hc_exit"
}

###############################################################################
# Receipt printers
###############################################################################
_success_receipt() {
  local health_json="$1" build_id="$2"
  printf '\n%s╔══════════════════════════════════════════════════════════╗%s\n' "$GREEN" "$RESET" >&2
  printf '%s║  ATOMIC DEPLOY SUCCESS                                   ║%s\n' "$GREEN" "$RESET" >&2
  printf '%s╚══════════════════════════════════════════════════════════╝%s\n' "$GREEN" "$RESET" >&2
  printf '  Timestamp    : %s\n' "$(_ts)" >&2
  printf '  Build ID     : %s\n' "${build_id:-unknown}" >&2
  printf '  App dir      : %s\n' "$APP_DIR" >&2
  printf '  pm2 app      : %s\n' "$PM2_APP_NAME" >&2
  printf '  Health check : GREEN\n' >&2
  printf '  Health JSON  :\n%s\n\n' "$health_json" >&2
}

_rollback_receipt() {
  local deploy_health_json="$1" rollback_health_json="$2" reason="$3"
  printf '\n%s╔══════════════════════════════════════════════════════════╗%s\n' "$RED" "$RESET" >&2
  printf '%s║  ATOMIC DEPLOY FAILED — AUTO-ROLLBACK EXECUTED           ║%s\n' "$RED" "$RESET" >&2
  printf '%s╚══════════════════════════════════════════════════════════╝%s\n' "$RED" "$RESET" >&2
  printf '  Timestamp        : %s\n' "$(_ts)" >&2
  printf '  App dir          : %s\n' "$APP_DIR" >&2
  printf '  pm2 app          : %s\n' "$PM2_APP_NAME" >&2
  printf '  Failure reason   : %s\n' "$reason" >&2
  if [[ -z "${DB_BACKUP:-}" ]]; then
    printf '  Database         : no snapshot was made (copies are manual-only); code/build rollback done, database snapshot restore skipped.\n' >&2
  fi
  printf '  Deploy health JSON (failed build):\n%s\n' "$deploy_health_json" >&2
  printf '  Rollback health JSON (restored build):\n%s\n\n' "$rollback_health_json" >&2
}

_unknown_receipt() {
  local health_json="$1" attempt="$2" max="$3"
  printf '\n%s╔══════════════════════════════════════════════════════════╗%s\n' "$YELLOW" "$RESET" >&2
  printf '%s║  ATOMIC DEPLOY — HEALTH CHECK UNKNOWN (exit 3)           ║%s\n' "$YELLOW" "$RESET" >&2
  printf '%s╚══════════════════════════════════════════════════════════╝%s\n' "$YELLOW" "$RESET" >&2
  printf '  Timestamp    : %s\n' "$(_ts)" >&2
  printf '  Attempt      : %s / %s\n' "$attempt" "$max" >&2
  printf '  Health JSON  :\n%s\n\n' "$health_json" >&2
}

_preflight_abort_receipt() {
  local reason="$1"
  printf '\n%s╔══════════════════════════════════════════════════════════╗%s\n' "$RED" "$RESET" >&2
  printf '%s║  ATOMIC DEPLOY ABORTED — PRE-FLIGHT FAILURE              ║%s\n' "$RED" "$RESET" >&2
  printf '%s╚══════════════════════════════════════════════════════════╝%s\n' "$RED" "$RESET" >&2
  printf '  Timestamp   : %s\n' "$(_ts)" >&2
  printf '  Reason      : %s\n' "$reason" >&2
  printf '  Note        : live .next directory was NOT touched.\n\n' >&2
}


###############################################################################
# Durable transaction receipt
###############################################################################
TRANSACTION_RECEIPT="${APP_DIR}/.atomic-deploy-transaction.json"

# The receipt is the crash-recovery source of truth. Every live artifact or
# dependency move is preceded by a receipt update naming the paths needed to
# reconcile that exact phase.
_ccbi_write_transaction_receipt() {
  local phase="$1"
  local tmp
  tmp="$(mktemp "${APP_DIR}/.atomic-deploy-transaction.json.tmp.XXXXXX")" || return 1
  local tx_rc=0
  CCBI_TX_PHASE="$phase" \
      CCBI_TX_REVISION="${DEPLOY_REVISION:-}" \
      CCBI_TX_RELEASE_DIR="${RELEASE_DIR:-}" \
      CCBI_TX_PREVIOUS_DEPS="${LIVE_NODE_MODULES_BACKUP:-${PREVIOUS_DEPS_BACKUP:-}}" \
      CCBI_TX_PREVIOUS_NEXT="${OLD_NEXT_PARK:-}" \
      CCBI_TX_CANDIDATE_NEXT="${CANDIDATE_NEXT_PARK:-}" \
      CCBI_TX_CANDIDATE_DEPS="${CANDIDATE_DEPS_PARK:-}" \
      CCBI_TX_BUILD_ID="${BUILD_ID:-}" \
      "$CC_NODE_BIN" - "$tmp" <<'NODETX' || tx_rc=$?
const fs = require('fs');
const file = process.argv[2];
const env = process.env;
const doc = {
  schema: 'atomic-deploy-transaction/1',
  phase: env.CCBI_TX_PHASE || 'UNKNOWN',
  revision: env.CCBI_TX_REVISION || '',
  release_dir: env.CCBI_TX_RELEASE_DIR || '',
  previous_deps_backup: env.CCBI_TX_PREVIOUS_DEPS || '',
  previous_next_park: env.CCBI_TX_PREVIOUS_NEXT || '',
  candidate_next_park: env.CCBI_TX_CANDIDATE_NEXT || '',
  candidate_deps_park: env.CCBI_TX_CANDIDATE_DEPS || '',
  build_id: env.CCBI_TX_BUILD_ID || '',
  pid: process.ppid,
  updated_at: new Date().toISOString()
};
const fd = fs.openSync(file, 'w');
fs.writeFileSync(fd, JSON.stringify(doc, null, 2) + '\n');
fs.fsyncSync(fd);
fs.closeSync(fd);
NODETX
  if [[ "$tx_rc" -ne 0 ]]; then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$TRANSACTION_RECEIPT" || { rm -f "$tmp"; return 1; }
  return 0
}

_ccbi_set_transaction_phase() {
  local phase="$1"
  TRANSACTION_PHASE="$phase"
  if ! _ccbi_write_transaction_receipt "$phase"; then
    _err "Failed to persist transaction phase ${phase}; refusing to continue."
    return 1
  fi
  return 0
}

# _ccbi_sync_worktree_to_deploy_revision — Phase 3 tail, strictly bounded.
# Moves the live APP_DIR worktree onto DEPLOY_REVISION so the served artifact
# and the source tree agree for the startup content guard. Hard preconditions:
#   * HEAD already == DEPLOY_REVISION → nothing to do (return 0).
#   * DIRTY tracked worktree (staged or unstaged changes) → ABORT the SYNC
#     ONLY (rc 1): the promoted artifact + dependencies stay in place; the
#     caller exits 2 with a loud receipt. Discarding dirty work is forbidden.
#   * On a branch whose tip is an ancestor of DEPLOY_REVISION (update.sh's
#     zero-downtime path: the live tree stays on main until promotion) → the
#     branch is fast-forwarded, so the checkout stays attached to it.
#   * Detached HEAD or any other branch → the sync lands on the deployed
#     commit (detached), which is exactly the state the guard attests.
# Untracked files are NOT dirt for this check (--untracked-files=no): the
# private candidate dir (.release-candidate.<pid> inside APP_DIR) is itself
# untracked, and untracked files neither affect the explicit-revision verify
# (it compares the COMMIT's inventory, not the worktree's) nor block
# `git checkout` unless a tracked file collides — in which case the checkout
# below fails and the sync still aborts loudly (rc 1).
# The move itself is `git checkout <sha>` on a proven-clean tree: it can only
# land on the verified commit or fail; on failure the sync aborts (rc 1).
_ccbi_sync_worktree_to_deploy_revision() {
  local live_head pre_dirty
  live_head="$(git -C "$APP_DIR" rev-parse HEAD 2>/dev/null || true)"
  if [[ -n "$live_head" && "$live_head" == "$DEPLOY_REVISION" ]]; then
    _ok "  Live worktree already at deployed revision ${DEPLOY_REVISION}; no sync needed."
    return 0
  fi
  pre_dirty="$(git -C "$APP_DIR" status --porcelain --untracked-files=no 2>/dev/null || echo 'unknown')"
  if [[ -n "$pre_dirty" ]]; then
    _preflight_abort_receipt "Live worktree is DIRTY (uncommitted changes) so it cannot be synced to deployed revision ${DEPLOY_REVISION}. The candidate artifact and dependencies are PROMOTED; the startup content guard will refuse (exit 78) until the tree is synced by hand: commit or shelve the live-tree changes, then run: git -C ${APP_DIR} checkout ${DEPLOY_REVISION}. Dirty state that blocked the sync:"
    printf '%s\n' "$pre_dirty" | head -20 >&2
    return 1
  fi
  if git -C "$APP_DIR" symbolic-ref --quiet HEAD >/dev/null 2>&1 \
     && git -C "$APP_DIR" merge-base --is-ancestor HEAD "$DEPLOY_REVISION" 2>/dev/null \
     && git -C "$APP_DIR" merge --ff-only --quiet "$DEPLOY_REVISION" 2>&1; then
    _ok "  Live worktree fast-forwarded to deployed revision ${DEPLOY_REVISION} (was ${live_head:-unknown})."
    return 0
  fi
  if git -C "$APP_DIR" checkout "$DEPLOY_REVISION" 2>&1; then
    _ok "  Live worktree synced to deployed revision ${DEPLOY_REVISION} (was ${live_head:-unknown})."
    return 0
  fi
  _preflight_abort_receipt "Could not sync the live worktree to deployed revision ${DEPLOY_REVISION} (was ${live_head:-unknown}). The candidate artifact and dependencies are PROMOTED; sync by hand: git -C ${APP_DIR} checkout ${DEPLOY_REVISION}."
  return 1
}

_ccbi_archive_transaction_receipt() {
  local outcome="$1"
  [[ -f "$TRANSACTION_RECEIPT" ]] || return 0
  local archive="${APP_DIR}/.atomic-deploy-transaction.reconciled.$(date +%Y%m%d-%H%M%S).$$"
  # A receipt that vanished between the -f test and the mv was already archived
  # or removed by a concurrent cleanup: that is the desired end state, not a
  # second failure to print over the real error (mv's own message is silenced
  # only when the receipt is genuinely gone).
  if ! mv "$TRANSACTION_RECEIPT" "$archive" 2>/dev/null; then
    [[ -e "$TRANSACTION_RECEIPT" ]] || return 0
    mv "$TRANSACTION_RECEIPT" "$archive" || return 1
  fi
  _log "  Transaction receipt archived (${outcome}): ${archive}"
  return 0
}

_ccbi_reconcile_move() {
  local from="$1" to="$2" what="$3"
  [[ -e "$from" ]] || return 0
  local displaced="${to}.reconciled.$$"
  local moved_target=0
  if [[ -e "$to" ]]; then
    rm -rf "$displaced" 2>/dev/null || true
    if mv "$to" "$displaced" 2>/dev/null; then
      moved_target=1
    else
      _err "Recovery failed: could not preserve the existing ${what} target ${to}."
      return 1
    fi
  fi
  if mv "$from" "$to" 2>/dev/null; then
    rm -rf "$displaced" 2>/dev/null || true
    _ok "  Recovered ${what}: ${to}"
    return 0
  fi
  _err "Recovery failed: could not move ${what} from ${from} to ${to}."
  if [[ "$moved_target" -eq 1 && -e "$displaced" ]]; then
    if mv "$displaced" "$to" 2>/dev/null; then
      _ok "  Existing ${what} target recovered to ${to}."
    else
      _err "CRITICAL: existing ${what} target remains displaced at ${displaced}."
    fi
  fi
  return 1
}

# Read a quoted flat-JSON field without depending on the later build-inventory
# helper. Receipt reconciliation must work before candidate preparation starts.
_ccbi_transaction_field() {
  local file="$1" key="$2"
  "$CC_NODE_BIN" - "$file" "$key" <<'NODEFIELD'
const fs = require('fs');
const file = process.argv[2];
const key = process.argv[3];
try {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))[key];
  process.stdout.write(['string', 'number'].includes(typeof value) ? String(value) : '');
} catch {}
NODEFIELD
}

# Remove the deploy-made candidate leftovers of a rolled-back deploy and archive
# the receipt. Shared by ROLLED_BACK_VERIFIED and the re-verified ROLLBACK_* phases.
_ccbi_finish_verified_rollback() {
  local d
  for d in "$1" "$2" "$3"; do
    [[ -n "$d" && -d "$d" ]] || continue
    # Receipts get hand-edited: delete only the names this script creates beside APP_DIR.
    case "$d" in
      "${APP_DIR%/}"/.release-candidate.*|"${APP_DIR%/}"/.next.candidate.*|"${APP_DIR%/}"/.node_modules.candidate.*)
        # direct child only: a '/' after the prefix (e.g. ".release-candidate.1/../data") is refused
        [[ "${d#"${APP_DIR%/}"/}" != */* ]] && { rm -rf "$d" || return 1; continue; } ;;
    esac
    _warn "  Not removing ${d}: not a deploy-made candidate directory of ${APP_DIR}; left in place."
  done
  _ccbi_archive_transaction_receipt "rollback-complete" || return 1
}

# What a green deploy leaves behind. Run by the deploy itself, or by the next run
# when the deploy was ended after its build went live. $1 = the live build's content digest.
_ccbi_clean_green_leftovers() {
  local live_inventory="$1" rollback_dir="${APP_DIR}/.next.rollback" rs_target
  # ── Cleanup rollback + parked build artefacts ──────────────────────────
  # MR-40: On a green deploy the rollback snapshot and any parked
  # .next.old.* directories are stale — the just-deployed build IS the new
  # known-good. Leaving these inside the app tree inflates the deploy,
  # leaks into backups, and confuses audits. The rollback lives in the git
  # history via atomic-deploy.sh's own code; disk snapshot is only needed
  # for immediate rollback within this deploy window. Non-fatal: cleanup
  # failures do not fail an otherwise-green deploy.
  _log "[5] Cleaning up rollback snapshot + parked build artefacts ..."
  if [[ -d "$rollback_dir" ]]; then
    rm -rf "$rollback_dir" 2>/dev/null \
      && _ok "  Rollback snapshot removed: ${rollback_dir}" \
      || _warn "  Could not remove rollback snapshot: ${rollback_dir}"
  fi
  find "$APP_DIR" -maxdepth 1 -type d -name '.next.old.*' -exec rm -rf {} + 2>/dev/null || true
  if [[ -d "${APP_DIR}/.next.PREDEPLOY" ]]; then
    rm -rf "${APP_DIR}/.next.PREDEPLOY" 2>/dev/null || true
  fi

  if [[ -f "${APP_DIR}/.deploy-rollback-state.json" ]]; then
    rs_target="$(_ccbi_transaction_field "${APP_DIR}/.deploy-rollback-state.json" failed_target_inventory_digest)"
    if [[ -n "$rs_target" && "$rs_target" == "$live_inventory" ]]; then
      rm -f "${APP_DIR}/.deploy-rollback-state.json" \
        && _ok "  Rollback receipt cleared — verified GREEN deploy of the exact failed-target content (${live_inventory})." \
        || _warn "  Could not remove .deploy-rollback-state.json — remove it manually after verifying this deploy."
    else
      _warn "  Rollback receipt NOT cleared: its failed_target (${rs_target:-unknown}) does not match this deploy's content (${live_inventory:-unknown}). Pending-repair state stays open."
    fi
  fi
}

# Reconcile a receipt left by an earlier process. This uses only receipt-recorded
# paths and observed filesystem state; it never assumes the current process owns
# the old in-memory variables.
_ccbi_reconcile_abandoned_transaction() {
  [[ -f "$TRANSACTION_RECEIPT" ]] || return 0
  local phase revision release_dir previous_deps previous_next candidate_next candidate_deps build_id live_build_id candidate_is_live _hc_json=""
  phase="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" phase)"
  revision="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" revision)"
  release_dir="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" release_dir)"
  previous_deps="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" previous_deps_backup)"
  previous_next="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" previous_next_park)"
  candidate_next="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" candidate_next_park)"
  candidate_deps="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" candidate_deps_park)"
  build_id="$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" build_id)"
  live_build_id=""
  if [[ -f "${APP_DIR}/.next/BUILD_ID" ]]; then
    live_build_id="$(cat "${APP_DIR}/.next/BUILD_ID" 2>/dev/null || true)"
  fi
  candidate_is_live=0
  if [[ -n "$build_id" && "$live_build_id" == "$build_id" ]]; then
    candidate_is_live=1
  fi
  _warn "Found abandoned atomic-deploy transaction in phase ${phase:-INVALID}."
  _warn "  Receipt: ${TRANSACTION_RECEIPT}"
  _warn "  Recorded revision: ${revision:-unknown}"

  case "$phase" in
    PREPARING|BUILDING|DEPENDENCIES)
      if [[ -n "$release_dir" && -d "$release_dir" ]]; then
        rm -rf "$release_dir" || {
          _err "Could not discard abandoned candidate release: ${release_dir}"
          return 1
        }
      fi
      _ok "  Abandoned candidate discarded; live release was never promoted."
      _ccbi_archive_transaction_receipt "candidate-discarded" || return 1
      return 0
      ;;

    PROMOTING|PROMOTING_DEPS|PROMOTING_ARTIFACT|PROMOTING_ARTIFACT_PARKED)
      # First deploy has no previous artifact to restore. If the crash happened
      # after the candidate artifact was moved but before CANDIDATE_LIVE was
      # persisted, preserve the complete candidate rather than pairing it with
      # the previous dependency tree.
      if [[ "$candidate_is_live" -eq 1 && -z "$previous_next" ]]; then
        if [[ -n "$release_dir" && -d "$release_dir" ]]; then
          rm -rf "$release_dir" || return 1
        fi
        _ok "  Complete candidate release was already promoted; preserving it and previous rollback material."
        _ccbi_archive_transaction_receipt "candidate-preserved" || return 1
        return 0
      fi
      if [[ -n "$previous_next" && -d "$previous_next" ]]; then
        _ccbi_reconcile_move "$previous_next" "${APP_DIR}/.next" "previous artifact" || return 1
      fi
      if [[ -n "$previous_deps" && -d "$previous_deps" ]]; then
        if [[ -d "${APP_DIR}/node_modules" && -n "$release_dir" && ! -d "${release_dir}/node_modules" ]]; then
          _ccbi_reconcile_move "${APP_DIR}/node_modules" "${release_dir}/node_modules" "candidate dependencies" || return 1
        fi
        _ccbi_reconcile_move "$previous_deps" "${APP_DIR}/node_modules" "previous dependencies" || return 1
      fi
      if [[ -n "$release_dir" && -d "$release_dir" ]]; then
        rm -rf "$release_dir" || {
          _err "Could not discard abandoned candidate release after restoring the previous release: ${release_dir}"
          return 1
        }
      fi
      _ok "  Previous complete release recovered from abandoned promotion."
      _ccbi_archive_transaction_receipt "promotion-recovered" || return 1
      return 0
      ;;

    PREVIOUS_LIVE)
      if [[ -n "$release_dir" && -d "$release_dir" ]]; then
        rm -rf "$release_dir" || {
          _err "Previous release was restored but its abandoned candidate directory could not be removed: ${release_dir}"
          return 1
        }
      fi
      _ok "  Previous complete release was already restored."
      _ccbi_archive_transaction_receipt "promotion-recovered" || return 1
      return 0
      ;;

    SERVICE_SWITCH)
      _err "Refusing automatic reconciliation: the candidate files are live but the PM2 switch outcome is unknown (phase SERVICE_SWITCH)."
      _err "Verify PM2 manually, then resolve the transaction receipt at ${TRANSACTION_RECEIPT}."
      return 1
      ;;

    CANDIDATE_LIVE|UNKNOWN|HEALTH_CHECK)
      # A deploy that ended in HEALTH_CHECK had switched pm2 onto its build. When
      # that build is the live one, its process is gone and it is healthy now, all
      # that is missing is the end of its own Phase 5: do that.
      if [[ "$phase" == "HEALTH_CHECK" && "$candidate_is_live" -eq 1 ]] \
         && ! ps -ww -p "$(_ccbi_transaction_field "$TRANSACTION_RECEIPT" pid)" -o args= 2>/dev/null | grep -q 'atomic-deploy' \
         && _run_health_check _hc_json; then
        # Receipts get hand-edited: only the directory name this script gives that backup.
        if [[ "$previous_deps" == "${APP_DIR%/}"/.node_modules.rollback.* && "${previous_deps#"${APP_DIR%/}"/}" != */* ]]; then
          rm -rf "$previous_deps" || return 1
        fi
        if [[ -n "$release_dir" && -d "$release_dir" ]]; then rm -rf "$release_dir" || return 1; fi
        _ccbi_clean_green_leftovers "$(_ccbi_transaction_field "${APP_DIR}/.next/build-inventory.json" inventory_digest)"
        _ccbi_archive_transaction_receipt "green" || return 1
        _ok "  Build ${build_id} of the interrupted deploy is live and healthy; that deploy is finished now."
        return 0
      fi
      # The complete candidate is already live. Preserve it and all rollback
      # material; only the private preparation copy is stale.
      if [[ -n "$release_dir" && -d "$release_dir" ]]; then
        rm -rf "$release_dir" || {
          _err "Candidate is live but its abandoned preparation directory could not be removed: ${release_dir}"
          return 1
        }
      fi
      _ok "  Complete candidate remains live; previous rollback material remains retained."
      _ccbi_archive_transaction_receipt "candidate-preserved" || return 1
      return 0
      ;;

    ROLLING_BACK|ROLLING_BACK_ARTIFACT|ROLLING_BACK_DEPS)
      if [[ -n "$candidate_next" && -d "$candidate_next" ]]; then
        _ccbi_reconcile_move "$candidate_next" "${APP_DIR}/.next" "candidate artifact" || return 1
      fi
      if [[ -n "$candidate_deps" && -d "$candidate_deps" ]]; then
        if [[ -d "${APP_DIR}/node_modules" && -n "$previous_deps" ]]; then
          _ccbi_reconcile_move "${APP_DIR}/node_modules" "$previous_deps" "previous dependencies" || return 1
        fi
        _ccbi_reconcile_move "$candidate_deps" "${APP_DIR}/node_modules" "candidate dependencies" || return 1
      fi
      _ok "  Complete candidate release recovered from interrupted rollback."
      _ccbi_archive_transaction_receipt "rollback-recovered" || return 1
      return 0
      ;;

    ROLLBACK_SERVICE|ROLLBACK_HEALTH|ROLLBACK_VERIFY_FAILED)
      # The rollback restored the prior files but its own service/health
      # verification never finished (or failed once, e.g. PM2 still booting).
      # Left as a refusal, this receipt blocked every later deploy until a
      # person hand-edited it (Nicole Hill, Shantia Whitfield, Brandy Adamson,
      # Cassandra Henriquez, Dec 2026). Re-verify NOW with the same health gate
      # the rollback uses: green on the prior release (not the candidate) is
      # exactly what ROLLED_BACK_VERIFIED means, so finish that bookkeeping.
      # Only deploy-made candidate dirs are removed; app data is never touched.
      local _hc_exit=0
      if [[ "$candidate_is_live" -eq 1 ]]; then
        _err "Refusing automatic reconciliation: the candidate build ${build_id} is still the live build (phase ${phase})."
        _err "Verify PM2 and health manually, then resolve the transaction receipt at ${TRANSACTION_RECEIPT}."
        return 1
      fi
      _run_health_check _hc_json || _hc_exit=$?
      if [[ "$_hc_exit" -ne 0 ]]; then
        _err "Refusing automatic reconciliation: rollback verification is incomplete (phase ${phase}) and the live release is not healthy (health exit ${_hc_exit})."
        _err "Verify PM2 and health manually, then resolve the transaction receipt at ${TRANSACTION_RECEIPT}."
        return 1
      fi
      _ok "  Live prior release is healthy; completing the unfinished rollback verification (phase ${phase})."
      _ccbi_finish_verified_rollback "$release_dir" "$candidate_next" "$candidate_deps" || return 1
      return 0
      ;;

    ROLLED_BACK_VERIFIED)
      _ccbi_finish_verified_rollback "$release_dir" "$candidate_next" "$candidate_deps" || return 1
      _ok "  Previous complete release was already rolled back and verified."
      return 0
      ;;

    *)
      _err "Invalid or unsupported abandoned transaction phase: ${phase:-missing}"
      return 1
      ;;
  esac
}

###############################################################################
# Validate required tools
###############################################################################
for _dep in pm2 npm python3 curl df; do
  if ! command -v "$_dep" &>/dev/null; then
    _err "Required dependency missing: $_dep"
    exit 2
  fi
done

###############################################################################
# Validate app dir
###############################################################################
if [[ ! -d "$APP_DIR" ]]; then
  _err "APP_DIR does not exist: $APP_DIR"
  _err "Pass --app-dir or set CC_APP_DIR"
  exit 2
fi

# PORT-FIX-2: a FLAG-LESS invocation must never deploy onto a scratch/non-CC
# directory. The old default (~/projects/mission-control) or a bare
# `bash scripts/atomic-deploy.sh` could target a directory that is NOT a
# validated blackceo-command-center checkout, restarting a stale/foreign app or
# spawning a second CC. Require --app-dir OR CC_APP_DIR OR a directory that
# structurally validates as a blackceo-command-center checkout (git repo whose
# origin names the CC repo, package.json present, and the canonical
# ecosystem.config.cjs present). Any other flag-less run exits non-zero BEFORE
# touching anything.
# Normalize a git remote to "host/owner/repo" and compare THAT, everywhere.
# A bare repo-name substring match accepted ANY remote URL carrying the name —
# https://evil.example/attacker/blackceo-command-center passed, and the deploy
# then ran against a foreign checkout (finding 34).
# Handles https://[user[:token]@]host/owner/repo(.git),
# ssh://git@host[:port]/owner/repo.git, scp-style git@host:owner/repo.git, and
# explicit filesystem paths. The host tier is emitted only for network forms
# (a scheme other than file://, a userinfo@, or a host:path scp form) and is
# dropped for file:// and bare paths, so a filesystem path can never match a
# network remote — not even one spelled ./github.com/<owner>/<repo> or
# github.com/<owner>/<repo> on disk. Trailing slashes, ".git" and userinfo are
# dropped; the id is lowercased because hosts and GitHub paths are
# case-insensitive.
# Must stay byte-identical in update.sh, check-updates.sh and
# scripts/atomic-deploy.sh; scripts/l21-remote-db-guards.test.sh compares them.
_cc_repo_id() {
  local u="$1" host="" id="" n=0 net=0
  local -a parts=()
  u="${u%/}"; u="${u%.git}"; u="${u%/}"
  case "$u" in
    file://*) u="${u#*://}" ;;
    *://*)    u="${u#*://}"; net=1 ;;
  esac
  case "$u" in *@*) u="${u#*@}"; net=1 ;; esac
  case "${u%%:*}" in
    */*|"") ;;
    *) if [ "${u%%:*}" != "$u" ]; then u="${u%%:*}/${u#*:}"; net=1; fi ;;
  esac
  if [ -z "$u" ]; then return 0; fi
  IFS='/' read -r -a parts <<< "$u"
  n="${#parts[@]}"
  if [ "$n" -lt 2 ]; then return 0; fi
  case "${parts[0]}" in
    localhost|*.*) if [ "$net" -eq 1 ]; then host="${parts[0]%%:*}"; fi ;;
  esac
  if [ -n "$host" ]; then
    id="$host/${parts[n-2]}/${parts[n-1]}"
  else
    id="${parts[n-2]}/${parts[n-1]}"
  fi
  printf '%s' "$id" | tr '[:upper:]' '[:lower:]'
}

CC_EXPECTED_REPO_ID="github.com/trevorotts1/blackceo-command-center"

if [[ "$APP_DIR_EXPLICIT" -eq 0 && -z "${CC_APP_DIR:-}" ]]; then
  _cc_remote="$(git -C "$APP_DIR" remote get-url origin 2>/dev/null || echo "")"
  _cc_id="$(_cc_repo_id "$_cc_remote")"
  _cc_valid=0
  if [[ -d "$APP_DIR/.git" ]] \
     && [[ -f "$APP_DIR/package.json" ]] \
     && [[ -f "$APP_DIR/ecosystem.config.cjs" ]] \
     && [[ "$_cc_id" == "$CC_EXPECTED_REPO_ID" ]]; then
    _cc_valid=1
  fi
  if [[ "$_cc_valid" -ne 1 ]]; then
    _err "PORT-FIX-2: flag-less invocation refused — $APP_DIR is not a validated blackceo-command-center checkout."
    _err "Pass --app-dir <path> (or export CC_APP_DIR) pointing at the real CC checkout."
    _err "Refusing to deploy onto a non-canonical/foreign directory (would restart a stale app or spawn a second CC)."
    exit 2
  fi
fi

if ! _ccbi_reconcile_abandoned_transaction; then
  _err "Refusing a new deploy while abandoned transaction recovery is incomplete. Resolve the receipt above and re-run."
  exit 2
fi

if ! DEPLOY_REVISION="$(git -C "$APP_DIR" rev-parse --verify "${DEPLOY_REVISION_INPUT}^{commit}" 2>/dev/null)"; then
  _err "Requested revision is not a valid commit in ${APP_DIR}: ${DEPLOY_REVISION_INPUT}"
  _err "Pass --revision <full-or-abbreviated-SHA> or set CC_DEPLOY_REVISION."
  exit 2
fi
_log "Verified deploy revision: ${DEPLOY_REVISION}"

DISK_CHECK_PATH="${DISK_PATH_OVERRIDE:-$APP_DIR}"

_banner "B.2 Atomic Deploy — ${APP_DIR}"
_log "pm2 app: ${PM2_APP_NAME}  port: ${PORT}  disk-min: ${DISK_MIN_GB}GB"

###############################################################################
# ─── PHASE 1: PRE-FLIGHT ────────────────────────────────────────────────────
###############################################################################
_banner "Phase 1 — Pre-flight"

# ── 1a. Disk gate: check free space; run cleanup first, then re-check ────────
_log "[1a] Disk gate (threshold: ${DISK_MIN_GB} GB)"
FREE_GB_BEFORE=$(_free_gb "$DISK_CHECK_PATH")
_log "  Free disk before cleanup: ${FREE_GB_BEFORE} GB on ${DISK_CHECK_PATH}"

if (( FREE_GB_BEFORE < DISK_MIN_GB )); then
  _warn "  Disk below ${DISK_MIN_GB} GB — running cleanup first ..."
  _disk_cleanup "$APP_DIR"
  FREE_GB_AFTER=$(_free_gb "$DISK_CHECK_PATH")
  _log "  Free disk after cleanup : ${FREE_GB_AFTER} GB"
  if (( FREE_GB_AFTER < DISK_MIN_GB )); then
    _preflight_abort_receipt "Insufficient disk space: ${FREE_GB_AFTER} GB free on ${DISK_CHECK_PATH} (need ${DISK_MIN_GB} GB). Cleanup could not reclaim enough space. Operator action required."
    exit 2
  fi
  _ok "  Disk gate passed after cleanup: ${FREE_GB_AFTER} GB free"
else
  _ok "  Disk gate passed: ${FREE_GB_BEFORE} GB free"
fi

# ── 1b'. Pin the runtime DATABASE_PATH for the restart ─────────────────────
# `pm2 restart --update-env` (Phase 4) copies THIS shell's environment into the
# app, but a variable this shell does not set keeps whatever value was baked
# into the pm2 process at its very first launch. On 2026-09-18 a VPS box kept
# DATABASE_PATH=/data/projects/data/mission-control.db (a directory that never
# existed) through every restart for weeks: the real 100 MB DB sat at
# <APP_DIR>/mission-control.db, the deploy backed THAT file up in 1b, then
# restarted the app with the stale path, health failed on `database_path`,
# the rollback failed the same way, and cc-start refused the old build.
# Resolve the runtime path ONCE here, the same way ecosystem.config.cjs does
# (--db-path, then a shell DATABASE_PATH whose directory exists, then
# DATABASE_PATH from .env.local, then the non-empty DB found in 1b) and export
# it so the restart, the health check and the app all agree on one file.
_abs_under_app() {
  # A relative database path is always relative to the app directory: the app
  # refuses a non-absolute DATABASE_PATH (deep-check database_path), and a
  # relative --db-path copied verbatim from .env.local rolled a client Mac back
  # and left its Command Center down on 2026-09-18.
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *)  printf '%s\n' "${APP_DIR}/$1" ;;
  esac
}
_configured_db_path() {
  local from_env_local
  if [[ -n "$DB_PATH_OVERRIDE" ]]; then
    _abs_under_app "$DB_PATH_OVERRIDE"; return 0
  fi
  if [[ -n "${DATABASE_PATH:-}" ]]; then
    if [[ -d "$(dirname "$DATABASE_PATH")" ]]; then
      printf '%s\n' "$DATABASE_PATH"; return 0
    fi
    _warn "  Shell DATABASE_PATH=${DATABASE_PATH} points into a directory that does not exist — ignoring it for the restart."
  fi
  if [[ -f "${APP_DIR}/.env.local" ]]; then
    from_env_local="$(sed -n -E 's/^[[:space:]]*(export[[:space:]]+)?DATABASE_PATH[[:space:]]*=[[:space:]]*//p' "${APP_DIR}/.env.local" | head -n 1 | sed -E "s/^[\"']//; s/[\"'][[:space:]]*$//")"
    if [[ -n "$from_env_local" ]]; then
      _abs_under_app "$from_env_local"
      return 0
    fi
  fi
  return 1
}
_resolve_runtime_db_path() {
  local configured
  configured="$(_configured_db_path || true)"
  if [[ -n "$configured" ]]; then printf '%s\n' "$configured"; return 0; fi
  if [[ -n "$DB_FILE" && -s "$DB_FILE" ]]; then
    printf '%s\n' "$DB_FILE"; return 0
  fi
  return 1
}

# Python interpreter for the SQLite blocks (finding 35). The pre-deploy snapshot
# is load-bearing: it writes the ONLY rollback source, and the restore-verifier
# below decides whether that source is usable. A `python3` earlier on PATH that
# is a shim/wrapper and exits 0 without doing the work would produce no backup
# (the 0-byte gate then refuses to deploy at all) or, worse, let the verifier
# "pass" without ever opening the file. So never trust the NAME: prove the
# interpreter imports sqlite3 and exposes Connection.backup(), and require a
# TOKEN on stdout — a drain-stdin-and-exit-0 shim satisfies any exit-code-only
# probe. CC_PYTHON pins the interpreter: when set it is used or the deploy
# aborts, so an explicit operator choice is never silently swapped.
_CC_PY_PROBE_TOKEN="cc-sqlite-online-backup-ok"
_cc_python_capable() {
  local cand="$1" out=""
  [[ -n "$cand" && -x "$cand" ]] || return 1
  out="$("$cand" -I -c 'import sqlite3,sys;sys.stdout.write("cc-sqlite-online-backup-ok" if hasattr(sqlite3.Connection,"backup") else "")' 2>/dev/null)" || return 1
  [[ "$out" == "$_CC_PY_PROBE_TOKEN" ]]
}
_cc_resolve_python() {
  local cand
  if [[ -n "${CC_PYTHON:-}" ]]; then
    if _cc_python_capable "$CC_PYTHON"; then printf '%s\n' "$CC_PYTHON"; return 0; fi
    _err "CC_PYTHON=${CC_PYTHON} cannot import sqlite3 with Connection.backup(); refusing to substitute another interpreter."
    return 1
  fi
  for cand in \
    "$(command -v python3 2>/dev/null || true)" \
    "$(command -v python 2>/dev/null || true)" \
    /usr/bin/python3 \
    /opt/homebrew/bin/python3 \
    /usr/local/bin/python3; do
    if _cc_python_capable "$cand"; then printf '%s\n' "$cand"; return 0; fi
  done
  _err "No Python interpreter with sqlite3 online backup (Connection.backup) found; refusing to deploy without a usable DB snapshot."
  return 1
}

# ── 1b. DB backup ─────────────────────────────────────────────────────────────
_log "[1b] Database backup (manual opt-in only)"
DB_FILE=""
if [[ -n "$DB_PATH_OVERRIDE" ]]; then
  DB_FILE="$DB_PATH_OVERRIDE"
else
  # FIX 34 (presentation rev2): the old candidate order resolved "${APP_DIR}/mission-control.db"
  # FIRST. On the operator box that repo-root file is a 0-byte decoy, so every
  # autodeploy backup was a 0-byte rollback source (see spec FIX 34). Now:
  #   1. LIVEDB (the real ~135MB WAL-mode DB) is tried first;
  #   2. every candidate additionally requires a NON-ZERO size (-s), so a
  #      decoy can never satisfy the match even if it wins the ordering.
  # 2026-09-18: the CONFIGURED path comes first. Contabo boxes keep the DB at
  # the path named in .env.local (e.g. <root>/workspace/mission-control.db or
  # <root>/data/openclaw.db); none of the fixed heuristics below matched, so
  # those boxes deployed with NO pre-deploy backup for months.
  for _candidate in \
    "$(_configured_db_path || true)" \
    "${HOME}/command-center/data/mission-control.db" \
    "/data/mission-control/mission-control.db" \
    "/data/projects/command-center/mission-control.db" \
    "${APP_DIR}/mission-control.db"; do
    if [[ -f "$_candidate" && -s "$_candidate" ]]; then
      DB_FILE="$_candidate"
      break
    fi
  done
fi

if [[ "$DB_BACKUP_OPT_IN" != "1" ]]; then
  # Default: NO database copy. The code/build rollback (.next.rollback) is unaffected;
  # only the database snapshot restore is unavailable for this deploy.
  _log "  No database copy made (default; copies are manual-only). Pass --db-backup or set CC_DB_BACKUP=1 to make one."
  DB_BACKUP=""
elif [[ -z "$DB_FILE" || ! -f "$DB_FILE" ]]; then
  _warn "  DB not found (no non-empty candidate among LIVEDB/APP_DIR/heuristic paths). Skipping DB backup."
  _warn "  Supply --db-path if the DB is at a non-standard location."
  DB_BACKUP=""
else
  # BUG-2 FIX: the ".autodeploy." infix is the marker that scopes retention
  # pruning (below, and in _disk_cleanup above) to backups THIS SCRIPT created.
  # Never drop this marker -- see the prune call below for why.
  DB_BACKUP="${DB_FILE}.backup.autodeploy.$(date +%Y%m%d-%H%M%S)"
  # Pre-check disk BEFORE the copy. The phase-1a gate above checks the deploy
  # as a whole; this checks that THIS copy specifically fits, so a truncated
  # .backup file can never be produced and then trusted as a rollback source.
  if ! oc_backup_precheck_disk "$DB_BACKUP" "$(oc_backup_size_kb "$DB_FILE")" "DB backup of ${DB_FILE}"; then
    _preflight_abort_receipt "Cannot back up the database at ${DB_FILE} — insufficient free disk (details above). Old build untouched."
    exit 2
  fi
  # FINDING 35: SQLite ONLINE BACKUP (Connection.backup), not `cp`.
  # The server is live. A preceding `PRAGMA wal_checkpoint(TRUNCATE)` reports
  # BUSY as a RESULT ROW (it does not raise) and the old code ignored both the
  # result and any failure, then copied only the main file — so committed
  # frames still in -wal could be missing from a structurally valid backup and
  # a rollback silently lost rows. Connection.backup() takes one consistent
  # snapshot of the source, WAL included, while writers keep running.
  # better-sqlite3 is deliberately NOT used here: this runs BEFORE `npm run
  # build`, so its native binding may be unbuilt/ABI-mismatched at this point.
  # FAIL-CLOSED: a snapshot that cannot complete aborts the deploy before the
  # build replaces the old .next. The partial file is removed.
  # The interpreter is resolved ONCE and PROVEN capable here (see
  # _cc_resolve_python): no silent fallback to a different python after a
  # failure — an unusable interpreter is the same abort as an unusable snapshot.
  PY_SQLITE=""
  if ! PY_SQLITE="$(_cc_resolve_python)"; then
    _preflight_abort_receipt "No usable Python interpreter for the SQLite online backup — refusing to continue without a rollback source. Old build untouched."
    exit 2
  fi
  _ok "  DB snapshot interpreter: ${PY_SQLITE}"
  DB_BACKUP_RC=0
  "$PY_SQLITE" -I - "$DB_FILE" "$DB_BACKUP" <<'PYBACKUP' || DB_BACKUP_RC=$?
import sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
# mode=rw on the SOURCE: a plain connect() CREATES a missing file, and an
# empty-schema snapshot of it is structurally valid — it would sail past the
# 0-byte and integrity checks and poison the rollback chain. A vanished source
# must fail the snapshot (rc != 0 -> abort receipt), never fabricate one.
src_uri = "file:" + src.replace("%", "%25").replace("?", "%3f").replace("#", "%23") + "?mode=rw"
source = sqlite3.connect(src_uri, uri=True, timeout=5)
try:
    dest = sqlite3.connect(dst, timeout=5)
    try:
        source.backup(dest)   # online backup: consistent snapshot incl. -wal
    finally:
        dest.close()
finally:
    source.close()
PYBACKUP
  if [[ "$DB_BACKUP_RC" -ne 0 ]]; then
    rm -f "$DB_BACKUP"
    _preflight_abort_receipt "DB snapshot of ${DB_FILE} could not be completed by SQLite's online backup (rc ${DB_BACKUP_RC}) — refusing to continue without a rollback source. Old build untouched."
    exit 2
  fi
  # FIX 34 (presentation rev2): a 0-byte/truncated backup is not a backup.
  # Fail the deploy before the build replaces the old .next — the pre-backup
  # .next snapshot (1c) has not run yet, so exiting here leaves everything
  # exactly as it was.
  if [[ ! -s "$DB_BACKUP" ]]; then
    _preflight_abort_receipt "DB backup at ${DB_BACKUP} is 0 bytes — refusing to continue (decoy/truncated source would poison the rollback chain). Old build untouched."
    rm -f "$DB_BACKUP"
    exit 2
  fi
  _ok "  DB backed up: ${DB_BACKUP} ($(oc_backup_size_kb "$DB_BACKUP") KB)"
  # FIX 34b (presentation rev3, spec REV 3): a backup that cannot be READ BACK
  # is not a backup — spec PROOF: "next backup is ~135MB and restores to a
  # working DB". The verifier opens THE BACKUP FILE ITSELF (the artifact a
  # rollback would restore) and reads its pages back via PRAGMA
  # integrity_check; a file whose pages are corrupt raises sqlite3.DatabaseError
  # (or reports a non-ok integrity result) and the deploy aborts (exit 2)
  # BEFORE the build replaces the old .next, so a poison backup never survives
  # into the rollback chain. A 0-byte / header-less file is refused on the
  # magic-header check before any integrity verdict. The online-backup block
  # above already produced a consistent snapshot (WAL included); this verifies
  # that snapshot parses end to end. FAIL-CLOSED: a non-zero verifier exit
  # aborts the deploy (exit 2) — a poison backup in the rollback chain is worse
  # than a delayed deploy; the backup itself is kept on disk for forensics.
  # The verifier must PROVE it ran: a positive token on stdout, not just exit 0.
  # An interpreter that swallows the heredoc and exits 0 would otherwise turn
  # "never opened the backup" into "verified" — the same false success finding
  # 35 is about, one layer up.
  DB_BACKUP_VERIFY_RC=0
  DB_BACKUP_VERIFY_OUT="$("$PY_SQLITE" -I - "$DB_BACKUP" 2>/dev/null <<'PYRESTORE'
import sqlite3, os, sys
ok = False
try:
    # A 0-byte / header-less file is not a DB: require the SQLite magic header
    # before trusting any integrity verdict from it.
    with open(sys.argv[1], "rb") as fh:
        ok = fh.read(16) == b"SQLite format 3\x00"
    if ok:
        chk = sqlite3.connect(sys.argv[1], timeout=5)
        try:
            row = chk.execute("PRAGMA integrity_check").fetchone()
            ok = bool(row) and str(row[0]).lower() == "ok"
        finally:
            chk.close()
except (sqlite3.DatabaseError, OSError):
    ok = False  # unreadable/malformed image is a failed verification
if not ok:
    sys.exit(9)
sys.stdout.write("RESTORE-VERIFIED")
PYRESTORE
)" || DB_BACKUP_VERIFY_RC=$?
  if [[ "$DB_BACKUP_VERIFY_RC" -ne 0 || "$DB_BACKUP_VERIFY_OUT" != "RESTORE-VERIFIED" ]]; then
    _preflight_abort_receipt "FIX 34b: DB backup at ${DB_BACKUP} FAILED restore-verification (integrity_check != ok) — refusing to continue; the backup is kept on disk for forensics. Old build untouched."
    exit 2
  fi
  # RETENTION: only now that this deploy's backup exists. Never prunes the
  # backup this run just wrote. Prefix scoped to the ".autodeploy." marker
  # (BUG-2 FIX) so this can NEVER match a human/operator-made backup file —
  # only ones this script's own Phase 1b code path created.
  oc_backup_prune "$(dirname "$DB_BACKUP")" "$(basename "$DB_FILE").backup.autodeploy." "$DB_BACKUP"
fi

# ── 1b''. Export the pinned runtime DATABASE_PATH (see the resolver above 1b) ──
RUNTIME_DB_PATH="$(_resolve_runtime_db_path || true)"
if [[ -n "$RUNTIME_DB_PATH" ]]; then
  export DATABASE_PATH="$RUNTIME_DB_PATH"
  _ok "  Runtime DATABASE_PATH pinned for the restart: ${DATABASE_PATH}"
else
  _warn "  Runtime DATABASE_PATH left unset (no --db-path, no usable shell value, no .env.local value, no DB found in 1b); ecosystem.config.cjs defaults apply."
fi

# ── 1c. Snapshot current .next as rollback artifact ───────────────────────────
# ROLLBACK-CORRUPTION GUARD: only snapshot NEXT_DIR over the existing rollback
# when NEXT_DIR is itself a validated build (has a BUILD_ID). Without this
# check, running the script against an ALREADY-BROKEN live .next (corrupted by
# any prior failure — this script, a crash, a manual edit, disk issue) would
# blindly `rm -rf` the last known-good rollback and replace it with the broken
# build, destroying the only escape hatch before Phase 2 has even attempted a
# new build. If a good rollback from a previous run already exists, it is kept
# untouched instead. Only when there is neither a validated live build nor a
# pre-existing rollback do we correctly have nothing to fall back to.
_log "[1c] Snapshotting .next as rollback artifact"
NEXT_DIR="${APP_DIR}/.next"
ROLLBACK_DIR="${APP_DIR}/.next.rollback"

# A rollback of ANOTHER build is still here only when the deploy that made it never
# ended green. Replace it only when the live build is healthy; otherwise it can be
# the only good copy.
if [[ -f "$NEXT_DIR/BUILD_ID" && -f "$ROLLBACK_DIR/BUILD_ID" ]] \
   && ! cmp -s "$NEXT_DIR/BUILD_ID" "$ROLLBACK_DIR/BUILD_ID" \
   && ! _run_health_check _LIVE_HEALTH_JSON; then
  _warn "  The live build is not healthy — keeping the earlier rollback artifact: ${ROLLBACK_DIR}"
  ROLLBACK_EXISTS=1
elif [[ -d "$NEXT_DIR" && -f "$NEXT_DIR/BUILD_ID" ]]; then
  rm -rf "$ROLLBACK_DIR"
  cp -r "$NEXT_DIR" "$ROLLBACK_DIR"
  _ok "  Rollback artifact created: ${ROLLBACK_DIR}"
  ROLLBACK_EXISTS=1
elif [[ -d "$ROLLBACK_DIR" && -f "$ROLLBACK_DIR/BUILD_ID" ]]; then
  _warn "  Live .next has no BUILD_ID (looks broken/partial) — refusing to overwrite the existing rollback with it."
  _warn "  Keeping the rollback artifact already on disk: ${ROLLBACK_DIR}"
  ROLLBACK_EXISTS=1
elif [[ -d "$NEXT_DIR" ]]; then
  _warn "  Live .next exists but has no BUILD_ID (looks broken/partial), and no prior rollback artifact exists."
  _warn "  On build failure, there is nothing safe to roll back to."
  ROLLBACK_EXISTS=0
else
  _warn "  No existing .next directory found — rollback artifact not created."
  _warn "  On build failure, there is nothing to roll back to."
  ROLLBACK_EXISTS=0
fi

# ── 1d. Kill non-canonical pm2 apps fighting for the canonical port ──────────
_log "[1d] Killing non-canonical pm2 apps fighting for port ${PORT}"
# PORT-AWARE selection (scripts/lib/pm2-port-zombies.py). The old logic here
# matched NAME KEYWORDS only ('mission-control'/'command-center'/'blackceo')
# and was port-blind. That had two production-breaking failure modes, both
# reachable on a live box running cc-prod (:4000) + blackceo-cc-demo-interview
# (:4600) + blackceo-cc-demo-dashboard (:4601):
#   1. It DELETED both RUNNING demo apps — keyword hit, ports unrelated.
#   2. It left the actual :4000 holder alive when that app's name carried no
#      keyword (cc-prod), so Phase 4 started a duplicate that fought it for
#      the port.
# An app is now selected ONLY if its name differs from the canonical AND it
# is bound to (lsof listener PID or a pm2 descendant of one) or declared on
# (pm2 args/env, args win) the canonical port. An app serving any other port
# can NEVER be selected. Fail-safe: a missing selector or unparseable jlist
# selects NOTHING — nothing is ever killed blind.
ZOMBIE_SELECTOR="${SCRIPT_DIR}/lib/pm2-port-zombies.py"
LISTENER_PIDS=""
if command -v lsof >/dev/null 2>&1; then
  # PIDs currently LISTENing on the canonical port. lsof is optional (absent
  # on some VPS containers); declared-port matching works without it.
  LISTENER_PIDS=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | tr '\n' ' ' || true)
fi
NON_CANONICAL=""
if [[ -f "$ZOMBIE_SELECTOR" ]]; then
  # LISTENER_PIDS is intentionally unquoted: one argv entry per PID.
  NON_CANONICAL=$(pm2 jlist 2>/dev/null \
    | python3 -s "$ZOMBIE_SELECTOR" "$PM2_APP_NAME" "$PORT" $LISTENER_PIDS 2>/dev/null || true)
else
  _warn "  Selector not found at ${ZOMBIE_SELECTOR} — skipping pm2 dedup (nothing is killed blind)."
fi

if [[ -n "$NON_CANONICAL" ]]; then
  while IFS= read -r zombie_name; do
    [[ -z "$zombie_name" ]] && continue
    _warn "  Killing non-canonical pm2 app fighting for port ${PORT}: '${zombie_name}'"
    pm2 delete "$zombie_name" 2>/dev/null || pm2 stop "$zombie_name" 2>/dev/null || true
  done <<< "$NON_CANONICAL"
  _ok "  Non-canonical port-fighters removed."
else
  _ok "  No non-canonical pm2 app is bound to or declared on port ${PORT}."
fi

# NATIVE-MODULE GATE: the running server must be able to LOAD and USE every
# native module it requires (better-sqlite3 class) BEFORE the build starts.
# npm ci can silently drop a platform binary; discovering that after the
# health check already failed wastes the whole deploy and forces manual
# recovery. The gate resolves the package from the app's own node_modules,
# then opens an in-memory SQLite database and executes a query, so a binary
# that merely exists but cannot load or execute is still rejected.
NATIVE_MODULE_GATES=( "better-sqlite3" )

_ccbi_native_gate() {
  # Usage: _ccbi_native_gate <directory-containing-node_modules>
  local _gate_dir="$1"
  local _gate_node="${CCBI_NODE_BIN:-$(command -v node)}"
  local _gate_mod
  if [[ -z "${_gate_node}" || ! -x "${_gate_node}" ]]; then
    _err "Native-module gate: Node executable not found or not executable (CCBI_NODE_BIN=${CCBI_NODE_BIN:-unset})."
    return 2
  fi
  for _gate_mod in "${NATIVE_MODULE_GATES[@]}"; do
    if ! (cd "$_gate_dir" && "$_gate_node" -e '
      const { createRequire } = require("module");
      const req = createRequire(process.argv[1] + "/node_modules/");
      let NativeModule = req(process.argv[2]);
      if (NativeModule && typeof NativeModule !== "function") NativeModule = NativeModule.default || NativeModule.NativeModule;
      if (typeof NativeModule !== "function") process.exit(4);
      const db = new NativeModule(":memory:");
      try {
        const row = db.prepare("SELECT 42 AS answer").get();
        if (!row || row.answer !== 42) process.exit(3);
      } finally {
        db.close();
      }
    ' "$_gate_dir" "$_gate_mod" >/dev/null 2>&1); then
      _err "Native-module gate failed for ${_gate_mod} in ${_gate_dir} (with ${_gate_node})."
      if [[ "$_gate_dir" == "$APP_DIR" ]]; then
        _err "The live release remains untouched. Do NOT run npm rebuild against the live tree; the isolated candidate is the only repair vehicle."
      else
        _err "The candidate is discarded and the live release remains untouched; the candidate must install a loadable native package."
      fi
      return 1
    fi
    _ok "  Native module ${_gate_mod} loads and opens SQLite."
  done
  return 0
}

# A failing live pre-flight gate is a diagnostic, not a repair operation.
# Candidate preparation must never mutate the live release. The isolated
# candidate runs `npm ci` and its own native gate; if that candidate gate fails,
# the existing abort path leaves the live release untouched.
if ! _ccbi_native_gate "$APP_DIR"; then
  _warn "  Pre-flight native gate failed: the currently installed runtime is degraded."
  _warn "  The live runtime will NOT be modified in place; the isolated candidate is the only repair vehicle."
fi
_ok "Phase 1 pre-flight completed; live native gate status recorded, candidate preparation may proceed."

# ── 1e. Stage a complete candidate release ──────────────────────────────────
# Candidate preparation must never mutate the live release. The candidate gets
# its own source copy, lockfile-pinned dependencies, generated files and build
# artifact. Nothing in APP_DIR is swapped until the candidate has built and
# passed its runtime gates.
TRANSACTION_PHASE="PREPARING"
RELEASE_DIR=""
LIVE_NODE_MODULES_BACKUP=""
PREVIOUS_DEPS_BACKUP=""
OLD_NEXT_PARK=""
CANDIDATE_NEXT_PARK=""
CANDIDATE_DEPS_PARK=""

_ccbi_discard_candidate_release() {
  [[ -n "${RELEASE_DIR:-}" && -d "$RELEASE_DIR" ]] || return 0
  rm -rf "$RELEASE_DIR" 2>/dev/null || {
    _warn "Could not remove candidate release directory: ${RELEASE_DIR}"
    return 1
  }
  return 0
}

_ccbi_restore_previous_dependencies() {
  # Usage: _ccbi_restore_previous_dependencies [keep-candidate-park]
  # Returns 0 only when the previous dependency tree is actually live.
  local _keep_candidate="${1:-}"
  if [[ -z "${LIVE_NODE_MODULES_BACKUP:-}" ]]; then
    return 0
  fi
  if [[ ! -d "$LIVE_NODE_MODULES_BACKUP" ]]; then
    _err "CRITICAL: previous dependency tree is missing at ${LIVE_NODE_MODULES_BACKUP}."
    return 1
  fi

  CANDIDATE_DEPS_PARK="${CANDIDATE_DEPS_PARK:-${APP_DIR}/.node_modules.candidate.$$}"
  local _moved_current=0
  if [[ -d "${APP_DIR}/node_modules" ]]; then
    rm -rf "$CANDIDATE_DEPS_PARK" 2>/dev/null || true
    if mv "${APP_DIR}/node_modules" "$CANDIDATE_DEPS_PARK" 2>/dev/null; then
      _moved_current=1
    else
      _err "CRITICAL: could not park the current dependency tree at ${CANDIDATE_DEPS_PARK}."
      return 1
    fi
  fi

  if mv "$LIVE_NODE_MODULES_BACKUP" "${APP_DIR}/node_modules" 2>/dev/null; then
    _ok "  Previous dependency tree restored: ${APP_DIR}/node_modules"
    if [[ "$_keep_candidate" != "keep-candidate-park" ]]; then
      rm -rf "$CANDIDATE_DEPS_PARK" 2>/dev/null || true
      CANDIDATE_DEPS_PARK=""
      PREVIOUS_DEPS_BACKUP=""
    fi
    LIVE_NODE_MODULES_BACKUP=""
    return 0
  fi

  _err "CRITICAL: failed to restore previous dependency tree from ${LIVE_NODE_MODULES_BACKUP}."
  local _recover_rc=0
  if [[ "$_moved_current" -eq 1 && -d "$CANDIDATE_DEPS_PARK" ]]; then
    if mv "$CANDIDATE_DEPS_PARK" "${APP_DIR}/node_modules" 2>/dev/null; then
      _ok "  Displaced dependency tree recovered to ${APP_DIR}/node_modules."
      CANDIDATE_DEPS_PARK=""
    else
      _err "CRITICAL: could not recover the displaced dependency tree from ${CANDIDATE_DEPS_PARK}."
      _recover_rc=1
    fi
  fi
  return 1
}

_ccbi_restore_previous_release() {
  local _failed=0
  if [[ -n "${OLD_NEXT_PARK:-}" ]]; then
    if [[ ! -d "$OLD_NEXT_PARK" ]]; then
      _err "CRITICAL: previous build artifact is missing at ${OLD_NEXT_PARK}."
      _failed=1
    else
      local _discarded="${APP_DIR}/.next.discarded.$$"
      local _moved_current=0
      if [[ -d "${APP_DIR}/.next" ]]; then
        rm -rf "$_discarded" 2>/dev/null || true
        if mv "${APP_DIR}/.next" "$_discarded" 2>/dev/null; then
          _moved_current=1
        else
          _err "CRITICAL: could not park the current artifact at ${_discarded}."
          _failed=1
        fi
      fi
      if [[ "$_failed" -eq 0 ]]; then
        if mv "$OLD_NEXT_PARK" "${APP_DIR}/.next" 2>/dev/null; then
          _ok "  Previous build artifact restored: ${APP_DIR}/.next"
          rm -rf "$_discarded" 2>/dev/null || true
          OLD_NEXT_PARK=""
        else
          _err "CRITICAL: failed to restore previous build artifact from ${OLD_NEXT_PARK}."
          if [[ "$_moved_current" -eq 1 && -d "$_discarded" ]]; then
            if mv "$_discarded" "${APP_DIR}/.next" 2>/dev/null; then
              _ok "  Displaced artifact recovered to ${APP_DIR}/.next."
            else
              _err "CRITICAL: could not recover the displaced artifact from ${_discarded}."
            fi
          fi
          _failed=1
        fi
      fi
    fi
  fi

  if ! _ccbi_restore_previous_dependencies; then
    _failed=1
  fi
  if [[ "$_failed" -ne 0 ]]; then
    return 1
  fi
  if ! _ccbi_set_transaction_phase PREVIOUS_LIVE; then
    _err "CRITICAL: previous release restored but transaction receipt update failed."
    return 1
  fi
  return 0
}

_ccbi_recover_interrupted_rollback() {
  local _failed=0
  if [[ -n "${CANDIDATE_NEXT_PARK:-}" && ! -d "$CANDIDATE_NEXT_PARK" && -d "${APP_DIR}/.next" ]]; then
    _ok "  Candidate artifact was never parked; it remains live."
    CANDIDATE_NEXT_PARK=""
  fi
  if [[ -n "${CANDIDATE_NEXT_PARK:-}" ]]; then
    if [[ ! -d "$CANDIDATE_NEXT_PARK" ]]; then
      _err "CRITICAL: candidate artifact park is missing at ${CANDIDATE_NEXT_PARK}."
      _failed=1
    else
      local _interrupted="${APP_DIR}/.next.interrupted.$$"
      local _moved_current=0
      if [[ -d "${APP_DIR}/.next" ]]; then
        rm -rf "$_interrupted" 2>/dev/null || true
        if mv "${APP_DIR}/.next" "$_interrupted" 2>/dev/null; then
          _moved_current=1
        else
          _err "CRITICAL: could not park the current artifact during rollback recovery."
          _failed=1
        fi
      fi
      if [[ "$_failed" -eq 0 ]]; then
        if mv "$CANDIDATE_NEXT_PARK" "${APP_DIR}/.next" 2>/dev/null; then
          _ok "  Interrupted rollback recovered the candidate artifact."
          CANDIDATE_NEXT_PARK=""
          rm -rf "$_interrupted" 2>/dev/null || true
        else
          _err "CRITICAL: could not recover the candidate artifact from ${CANDIDATE_NEXT_PARK}."
          if [[ "$_moved_current" -eq 1 && -d "$_interrupted" ]]; then
            if mv "$_interrupted" "${APP_DIR}/.next" 2>/dev/null; then
              _ok "  Current artifact recovered to ${APP_DIR}/.next."
            else
              _err "CRITICAL: could not recover the current artifact from ${_interrupted}."
            fi
          fi
          _failed=1
        fi
      fi
    fi
  fi

  if [[ -n "${CANDIDATE_DEPS_PARK:-}" && ! -d "$CANDIDATE_DEPS_PARK" && -d "${APP_DIR}/node_modules" ]]; then
    _ok "  Candidate dependencies were never parked; they remain live."
    CANDIDATE_DEPS_PARK=""
  fi
  if [[ -n "${CANDIDATE_DEPS_PARK:-}" ]]; then
    if [[ ! -d "$CANDIDATE_DEPS_PARK" ]]; then
      _err "CRITICAL: candidate dependency park is missing at ${CANDIDATE_DEPS_PARK}."
      _failed=1
    else
      local _moved_previous=0
      if [[ -d "${APP_DIR}/node_modules" ]]; then
        if [[ -z "${PREVIOUS_DEPS_BACKUP:-}" ]]; then
          _err "CRITICAL: cannot recover candidate dependencies because the previous dependency backup path is unavailable."
          _failed=1
        elif mv "${APP_DIR}/node_modules" "$PREVIOUS_DEPS_BACKUP" 2>/dev/null; then
          _moved_previous=1
        else
          _err "CRITICAL: could not move the current dependency tree back to ${PREVIOUS_DEPS_BACKUP}."
          _failed=1
        fi
      fi
      if [[ "$_failed" -eq 0 ]]; then
        if mv "$CANDIDATE_DEPS_PARK" "${APP_DIR}/node_modules" 2>/dev/null; then
          _ok "  Interrupted rollback recovered the candidate dependencies."
          CANDIDATE_DEPS_PARK=""
          LIVE_NODE_MODULES_BACKUP="$PREVIOUS_DEPS_BACKUP"
        else
          _err "CRITICAL: could not recover candidate dependencies from ${CANDIDATE_DEPS_PARK}."
          if [[ "$_moved_previous" -eq 1 ]]; then
            if mv "$PREVIOUS_DEPS_BACKUP" "${APP_DIR}/node_modules" 2>/dev/null; then
              _ok "  Current dependency tree recovered to ${APP_DIR}/node_modules."
            else
              _err "CRITICAL: could not recover the current dependency tree from ${PREVIOUS_DEPS_BACKUP}."
            fi
          fi
          _failed=1
        fi
      fi
    fi
  fi

  if [[ "$_failed" -ne 0 ]]; then
    return 1
  fi
  if ! _ccbi_set_transaction_phase CANDIDATE_LIVE; then
    _err "CRITICAL: candidate release recovered but transaction receipt update failed."
    return 1
  fi
  _warn "  Explicit rollback was interrupted; the complete candidate release was restored."
  return 0
}

# Switch PM2 onto the release currently present in APP_DIR. Returns failure when
# restart, reload, or start fails; callers must not run a health check after a
# failed switch because an old healthy process can make that check pass.
_ccbi_pm2_switch() {
  # --stop-exit-codes 78 refreshes the registered definition: a restart alone
  # keeps whatever the app was first started with, so a box started before
  # ecosystem.config.cjs gained stop_exit_codes (or started via `pm2 start npm`)
  # would restart-loop on a stale build (exit 78) forever. It persists through
  # the Phase 5 `pm2 save`.
  if pm2 list 2>/dev/null | grep -q "$PM2_APP_NAME"; then
    if pm2 restart "$PM2_APP_NAME" --update-env --stop-exit-codes 78 >/dev/null 2>&1; then
      return 0
    fi
    _warn "  pm2 restart failed — trying pm2 reload ..."
    if pm2 reload "$PM2_APP_NAME" --update-env --stop-exit-codes 78 >/dev/null 2>&1; then
      return 0
    fi
    _err "  pm2 restart AND reload failed for '${PM2_APP_NAME}'."
    return 1
  fi

  _warn "  pm2 app '${PM2_APP_NAME}' not found in pm2 list."
  _warn "  Attempting pm2 start from ${APP_DIR} ..."
  cd "$APP_DIR" || return 1
  if [[ -f "$APP_DIR/ecosystem.config.cjs" ]]; then
    if CC_PORT="$PORT" \
       DATABASE_PATH="${DB_PATH_OVERRIDE:-${DATABASE_PATH:-}}" \
       CC_INSTALL_DIR="$APP_DIR" \
       pm2 start "$APP_DIR/ecosystem.config.cjs" --update-env >/dev/null 2>&1; then
      return 0
    fi
    _err "  pm2 start from ${APP_DIR}/ecosystem.config.cjs failed."
    return 1
  fi
  if CC_PORT="$PORT" pm2 start npm --name "$PM2_APP_NAME" --update-env --stop-exit-codes 78 -- start >/dev/null 2>&1; then
    return 0
  fi
  _err "  fallback pm2 start npm failed for '${PM2_APP_NAME}'."
  return 1
}

# Explicit transaction phases make EXIT cleanup safe:
# PREPARING/BUILDING discards only the private candidate; PROMOTING restores the
# complete previous release; a live candidate is never partially rolled back.
# Invoked by the EXIT trap below.
# shellcheck disable=SC2329
_ccbi_on_exit_cleanup() {
  local _cleanup_rc=0
  case "${TRANSACTION_PHASE:-PREPARING}" in
    PREPARING|BUILDING|DEPENDENCIES)
      if _ccbi_discard_candidate_release; then
        _ccbi_archive_transaction_receipt "candidate-discarded" || _cleanup_rc=1
      else
        _cleanup_rc=1
      fi
      ;;
    PROMOTING)
      if _ccbi_restore_previous_release; then
        if _ccbi_discard_candidate_release; then
          _ccbi_archive_transaction_receipt "promotion-recovered" || _cleanup_rc=1
        else
          _cleanup_rc=1
        fi
      else
        _err "CRITICAL: promotion cleanup failed; previous release was NOT fully restored."
        _cleanup_rc=1
      fi
      ;;
    PREVIOUS_LIVE)
      if _ccbi_discard_candidate_release; then
        _ccbi_archive_transaction_receipt "promotion-recovered" || _cleanup_rc=1
      else
        _cleanup_rc=1
      fi
      ;;
    ROLLING_BACK|ROLLING_BACK_ARTIFACT|ROLLING_BACK_DEPS)
      if _ccbi_recover_interrupted_rollback; then
        _ccbi_archive_transaction_receipt "rollback-recovered" || _cleanup_rc=1
      else
        _err "CRITICAL: interrupted-rollback cleanup failed; candidate release was NOT fully restored."
        _cleanup_rc=1
      fi
      ;;
    *)
      # CANDIDATE_LIVE and UNKNOWN are complete filesystem states. Unverified
      # rollback service phases are intentionally retained for reconciliation.
      ;;
  esac
  return "$_cleanup_rc"
}
trap _ccbi_on_exit_cleanup EXIT

# Invoked by the signal traps below.
# shellcheck disable=SC2329
_ccbi_on_signal_cleanup() {
  local cleanup_rc=0
  _ccbi_on_exit_cleanup || cleanup_rc=$?
  trap - EXIT
  if [[ "$cleanup_rc" -ne 0 ]]; then
    _err "Signal cleanup failed; transaction recovery is incomplete and the receipt is retained."
    exit 1
  fi
  exit 130
}
trap _ccbi_on_signal_cleanup INT TERM HUP

_log "[1e] Staging complete candidate release from verified revision ${DEPLOY_REVISION}"
if [[ ! -f "${APP_DIR}/package-lock.json" ]]; then
  _preflight_abort_receipt "package-lock.json missing in ${APP_DIR} — refusing to stage dependencies. Old build untouched."
  exit 2
fi
BUILD_INVENTORY_LIB="${SCRIPT_DIR}/lib/build-inventory.sh"
if [[ ! -f "$BUILD_INVENTORY_LIB" ]]; then
  _err "scripts/lib/build-inventory.sh not found beside atomic-deploy.sh — content inventory unavailable."
  _err "Refusing to build an unverifiable artifact (PRES-046)."
  exit 2
fi
# shellcheck source=lib/build-inventory.sh
source "$BUILD_INVENTORY_LIB"

RELEASE_DIR="${APP_DIR}/.release-candidate.$$"
rm -rf "$RELEASE_DIR" 2>/dev/null || true
mkdir -p "$RELEASE_DIR" || { _err "Failed to create candidate release directory."; exit 2; }
if ! _ccbi_set_transaction_phase PREPARING; then
  exit 2
fi

# The source of truth is the verified commit, never APP_DIR's mutable working
# tree. git archive extracts exactly that commit; environment files remain
# runtime inputs and are copied explicitly below.
if ! (git -C "$APP_DIR" archive "$DEPLOY_REVISION" | tar -x -C "$RELEASE_DIR"); then
  _err "Failed to extract requested revision ${DEPLOY_REVISION} into ${RELEASE_DIR}."
  _preflight_abort_receipt "Candidate source extraction from revision ${DEPLOY_REVISION} failed. Live release untouched."
  exit 2
fi
for _release_env in .env .env.production .env.production.local .env.local; do
  if [[ -f "${APP_DIR}/${_release_env}" ]]; then
    cp -p "${APP_DIR}/${_release_env}" "${RELEASE_DIR}/${_release_env}" || {
      _err "Failed to copy candidate environment file: ${_release_env}"
      exit 2
    }
  fi
done

CANDIDATE_SOURCE_INVENTORY="$(_ccbi_inventory_digest "$RELEASE_DIR")" || {
  _err "Failed to compute the candidate source inventory for revision ${DEPLOY_REVISION}."
  exit 2
}
PRE_BUILD_INVENTORY="$CANDIDATE_SOURCE_INVENTORY"
_log "  Candidate source inventory for ${DEPLOY_REVISION}: ${PRE_BUILD_INVENTORY}"

# --include=dev (2026-09-18): a container that exports NODE_ENV=production makes
# npm default to omit=dev, so tailwindcss / typescript / postcss never reach the
# candidate and `next build` fails with "Cannot find module tailwindcss" /
# "Can't resolve @/components/...". The build needs dev dependencies; say so.
if ! (cd "$RELEASE_DIR" && npm ci --no-audit --no-fund --prefer-offline --ignore-scripts=false --include=dev 2>&1 | tee "$RELEASE_DIR/npm-ci.log"); then
  _preflight_abort_receipt "Dependency staging failed (npm ci). Live source, dependencies and artifact untouched."
  exit 2
fi
CANDIDATE_SOURCE_INVENTORY="$(_ccbi_inventory_digest "$RELEASE_DIR")" || {
  _err "Failed to re-check the candidate source inventory after npm ci."
  exit 2
}
if [[ "$CANDIDATE_SOURCE_INVENTORY" != "$PRE_BUILD_INVENTORY" ]]; then
  _preflight_abort_receipt "npm ci changed a compile-affecting candidate input. Live release untouched."
  exit 2
fi
if ! _ccbi_native_gate "$RELEASE_DIR"; then
  _preflight_abort_receipt "Native-module gate failed on staged dependencies. Live source, dependencies and artifact untouched."
  exit 2
fi
if ! _ccbi_set_transaction_phase DEPENDENCIES; then
  exit 2
fi
_ok "  Candidate source, dependencies and environment staged in ${RELEASE_DIR}."

###############################################################################
_banner "Phase 2 — Build (candidate release)"

if ! _ccbi_set_transaction_phase BUILDING; then exit 2; fi
BUILD_TMP_NAME=".next.tmp.$(date +%Y%m%d-%H%M%S)-$$"
BUILD_TMP="${RELEASE_DIR}/${BUILD_TMP_NAME}"
_log "Building into candidate artifact directory: ${BUILD_TMP}"
BUILD_START_TS=$(date +%s 2>/dev/null || echo 0)

# The live source tree captured above is the freshness oracle. The build runs
# in the private candidate copy, so APP_DIR remains untouched while still
# being attested after the build.
cd "$RELEASE_DIR" || exit 2
CCBI_TSCONFIG_SNAPSHOT=""
if [[ -f "$RELEASE_DIR/tsconfig.json" ]]; then
  CCBI_TSCONFIG_SNAPSHOT="$(mktemp "${TMPDIR:-/tmp}/ccbi-candidate-tsconfig-XXXXXX")" || {
    _err "Failed to snapshot the candidate tsconfig.json before build."
    exit 2
  }
  cp -p "$RELEASE_DIR/tsconfig.json" "$CCBI_TSCONFIG_SNAPSHOT" || {
    _err "Failed to copy the candidate tsconfig.json snapshot."
    exit 2
  }
fi

BUILD_EXIT_FILE=$(mktemp "${TMPDIR:-/tmp}/atomic-build-exit-XXXXXX")
echo "2" > "$BUILD_EXIT_FILE"
export BUILD_EXIT_FILE

_log "Running: npm run build  (output: ${BUILD_TMP}, node: ${CC_NODE_BIN})"
(
  NEXT_DIST_DIR="$BUILD_TMP_NAME" npm run build 2>&1
  echo $? > "$BUILD_EXIT_FILE"
) | while IFS= read -r line; do
  printf '%s[build] %s%s\n' "${CYAN}" "${RESET}" "$line" >&2
done
BUILD_EXIT=$(cat "$BUILD_EXIT_FILE" 2>/dev/null || echo 2)
rm -f "$BUILD_EXIT_FILE"
_log "  npm run build exited: ${BUILD_EXIT}"

BUILD_ID_FILE="${BUILD_TMP}/BUILD_ID"
# The fallback for Next versions that ignore NEXT_DIST_DIR is also private to the
# candidate release and cannot touch the live artifact.
if [[ ! -f "$BUILD_ID_FILE" && -f "${RELEASE_DIR}/.next/BUILD_ID" ]]; then
  _warn "  NEXT_DIST_DIR not respected by this Next.js version — build went to the candidate .next directory."
  NEXT_BUILD_ID_MTIME=$(stat -c%Y "${RELEASE_DIR}/.next/BUILD_ID" 2>/dev/null \
    || stat -f%m "${RELEASE_DIR}/.next/BUILD_ID" 2>/dev/null \
    || echo 0)
  if (( NEXT_BUILD_ID_MTIME < BUILD_START_TS )); then
    _preflight_abort_receipt "Build failed: candidate BUILD_ID is stale. Live source, dependencies and artifact untouched."
    exit 2
  fi
  mv "${RELEASE_DIR}/.next" "$BUILD_TMP" 2>/dev/null || {
    _preflight_abort_receipt "Failed to move candidate .next output to the build artifact directory. Live release untouched."
    exit 2
  }
  BUILD_ID_FILE="${BUILD_TMP}/BUILD_ID"
fi

if [[ ! -f "$BUILD_ID_FILE" ]]; then
  _err "Build FAILED — BUILD_ID not present in candidate output (${BUILD_TMP})."
  _preflight_abort_receipt "Build exited ${BUILD_EXIT} or BUILD_ID absent. Live source, dependencies and artifact untouched."
  exit 2
fi
BUILD_ID_MTIME=$(stat -c%Y "$BUILD_ID_FILE" 2>/dev/null \
  || stat -f%m "$BUILD_ID_FILE" 2>/dev/null \
  || echo 0)
if (( BUILD_ID_MTIME < BUILD_START_TS )); then
  _err "  BUILD_ID mtime (${BUILD_ID_MTIME}) predates build start (${BUILD_START_TS})."
  _preflight_abort_receipt "Build failed: candidate BUILD_ID is stale. Live source, dependencies and artifact untouched."
  exit 2
fi
if [[ "$BUILD_EXIT" -ne 0 ]]; then
  _err "Build FAILED — npm run build exited ${BUILD_EXIT}."
  _preflight_abort_receipt "npm run build exited ${BUILD_EXIT}. Live source, dependencies and artifact untouched."
  exit 2
fi
BUILD_ID=$(cat "$BUILD_ID_FILE" 2>/dev/null || echo "unknown")
_ok "Build succeeded. BUILD_ID: ${BUILD_ID}"

# Undo Next's legitimate build-generated tsconfig edit in the private candidate,
# then prove that every compile-affecting candidate input still matches the live
# source captured before copying. A build stub that mutates candidate source is
# rejected even when APP_DIR itself remained unchanged.
if [[ -n "${CCBI_TSCONFIG_SNAPSHOT:-}" && -f "$CCBI_TSCONFIG_SNAPSHOT" ]]; then
  cp -p "$CCBI_TSCONFIG_SNAPSHOT" "$RELEASE_DIR/tsconfig.json" 2>/dev/null || true
  rm -f "$CCBI_TSCONFIG_SNAPSHOT" 2>/dev/null || true
  CCBI_TSCONFIG_SNAPSHOT=""
fi
CANDIDATE_SOURCE_INVENTORY="$(_ccbi_inventory_digest "$RELEASE_DIR")" || {
  _err "Failed to re-check the candidate source inventory after the build."
  _preflight_abort_receipt "Post-build candidate content inventory computation failed. Candidate discarded; live release untouched."
  exit 2
}
if [[ "$CANDIDATE_SOURCE_INVENTORY" != "$PRE_BUILD_INVENTORY" ]]; then
  _err "  FROZEN-SOURCE VIOLATION: candidate compile inputs changed during the build."
  _err "  Live inventory:       ${PRE_BUILD_INVENTORY}"
  _err "  Candidate inventory: ${CANDIDATE_SOURCE_INVENTORY}"
  _preflight_abort_receipt "FROZEN-SOURCE VIOLATION (PRES-046): candidate compile-affecting inputs changed during compilation. Candidate discarded; live release untouched."
  exit 2
fi

if ! _ccbi_native_gate "$RELEASE_DIR"; then
  _err "Post-build: candidate dependencies cannot load or use the native modules."
  _preflight_abort_receipt "Post-build native-module gate failed — candidate discarded; live release untouched."
  exit 2
fi

# The candidate inventory is the explicit-revision inventory. The live worktree
# is synced to the deployed revision at the Phase 3 head (below) when it names
# a different revision than HEAD, so cc-start.sh's content guard verifies the
# served artifact against the tree it was built from; cc-start.sh itself is
# unchanged and still refuses any genuine artifact-vs-tree mismatch.
POST_BUILD_INVENTORY="$CANDIDATE_SOURCE_INVENTORY"
_ok "  Frozen-source proof passed — candidate matches revision ${DEPLOY_REVISION} (${POST_BUILD_INVENTORY})."

CCBI_SOURCE_SHA_OVERRIDE="$DEPLOY_REVISION"
CCBI_DIRTY_DIGEST_OVERRIDE="explicit-revision"
if ! _ccbi_write_manifest "$RELEASE_DIR" "$BUILD_TMP" "$BUILD_ID" "$BUILD_START_TS"; then
  unset CCBI_SOURCE_SHA_OVERRIDE CCBI_DIRTY_DIGEST_OVERRIDE
  _err "Failed to write build-inventory.json into ${BUILD_TMP}."
  _preflight_abort_receipt "Build manifest write failed. Candidate discarded; live release untouched."
  exit 2
fi
unset CCBI_SOURCE_SHA_OVERRIDE CCBI_DIRTY_DIGEST_OVERRIDE
_ok "  Immutable manifest written into candidate build output (revision ${DEPLOY_REVISION}, inventory ${POST_BUILD_INVENTORY})"

###############################################################################
# ─── PHASE 3: CONTROLLED PROMOTION ───────────────────────────────────────────
###############################################################################
_banner "Phase 3 — Controlled promotion"

_log "Promoting complete candidate release (artifact + dependencies)"
LIVE_NODE_MODULES_BACKUP="${APP_DIR}/.node_modules.rollback.$$"
PREVIOUS_DEPS_BACKUP="$LIVE_NODE_MODULES_BACKUP"
OLD_NEXT_PARK="${APP_DIR}/.next.old.$$"
if ! _ccbi_set_transaction_phase PROMOTING; then
  exit 2
fi

if [[ ! -d "${APP_DIR}/node_modules" ]]; then
  _err "Live node_modules is missing; refusing an unverifiable promotion."
  _preflight_abort_receipt "Cannot promote a candidate without a live dependency tree to preserve."
  exit 2
fi
mv "${APP_DIR}/node_modules" "$LIVE_NODE_MODULES_BACKUP" || {
  _err "Failed to park live node_modules for promotion."
  _preflight_abort_receipt "Could not preserve the live dependency tree; promotion refused."
  exit 2
}
if ! mv "${RELEASE_DIR}/node_modules" "${APP_DIR}/node_modules"; then
  _err "Failed to promote candidate dependencies; restoring previous dependencies."
  if _ccbi_restore_previous_dependencies; then
    _preflight_abort_receipt "Candidate dependency promotion failed; previous dependencies restored."
  else
    _preflight_abort_receipt "Candidate dependency promotion FAILED and dependency restoration FAILED. Manual recovery is required."
  fi
  exit 2
fi

if [[ -d "${APP_DIR}/.next" ]]; then
  mv "${APP_DIR}/.next" "$OLD_NEXT_PARK" || {
    _err "Failed to park live .next for promotion; restoring previous dependencies."
    if _ccbi_restore_previous_dependencies; then
      _preflight_abort_receipt "Could not preserve the live artifact; promotion refused and previous dependencies restored."
    else
      _preflight_abort_receipt "Could not preserve the live artifact and dependency restoration FAILED. Manual recovery is required."
    fi
    exit 2
  }
fi
if ! mv "$BUILD_TMP" "${APP_DIR}/.next"; then
  _err "CRITICAL: Failed to move the candidate artifact into .next — restoring the previous release."
  if _ccbi_restore_previous_release; then
    _preflight_abort_receipt "Candidate artifact promotion failed; previous complete release restored."
  else
    _preflight_abort_receipt "Candidate artifact promotion FAILED and complete-release restoration FAILED. Manual recovery is required."
  fi
  exit 2
fi
if ! _ccbi_set_transaction_phase CANDIDATE_LIVE; then
  exit 2
fi
# Phase 3 tail: the promoted artifact was built from DEPLOY_REVISION. Sync the
# live worktree onto that same commit so the startup content guard compares the
# artifact against the tree it came from. Bounded: already-there is a no-op;
# a dirty tree aborts the sync loudly (exit 2) without discarding any work.
if ! _ccbi_sync_worktree_to_deploy_revision; then
  exit 2
fi
rm -rf "$OLD_NEXT_PARK" 2>/dev/null || true
OLD_NEXT_PARK=""
_ok "Complete candidate release promoted (BUILD_ID: ${BUILD_ID})."

###############################################################################
# ─── PHASE 4: RESTART + HEALTH VERIFICATION ───────────────────────────────────
###############################################################################
_banner "Phase 4 — Restart + Health verification"

# PM2 --update-env MERGES the caller environment into the persisted process
# environment; omitting a key does not delete it. Pin the artifact directory so
# the stale value is explicitly reconciled.
# RELATIVE, never absolute: next.config.mjs path.join()s this onto the project
# dir, so an absolute value makes `next start` miss the build (see cc-start.sh).
export NEXT_DIST_DIR=".next"
_log "Explicitly reconciling PM2 NEXT_DIST_DIR to ${NEXT_DIST_DIR} (relative to ${APP_DIR})"

_log "[4a] Switching pm2 app '${PM2_APP_NAME}' onto the fresh build ..."
if ! _ccbi_set_transaction_phase SERVICE_SWITCH; then
  exit 2
fi
if ! _ccbi_pm2_switch; then
  _err "  PM2 switch FAILED; refusing to health-check because an old healthy process could produce a false green."
  HEALTH_JSON="{\"green\":false,\"error\":\"pm2 switch failed\"}"
  HEALTH_EXIT=1
else
  if ! _ccbi_set_transaction_phase HEALTH_CHECK; then
    exit 2
  fi
  _ok "  PM2 switch succeeded for '${PM2_APP_NAME}'."
  # Bounded readiness poll instead of a flat sleep: wait until pm2 reports a
  # live pid for the app AND the local /api/health answers 200. Never fatal:
  # on timeout the health check below measures (and exit 3 is retried).
  _wait_s="${CC_POST_SWITCH_WAIT:-60}"
  _log "  Waiting up to ${_wait_s}s for '${PM2_APP_NAME}' to be online and answering on port ${PORT} ..."
  _t0=$SECONDS; _ready=0
  while (( SECONDS - _t0 < _wait_s )); do
    _pid="$(pm2 pid "$PM2_APP_NAME" 2>/dev/null | tr -d '[:space:]')"
    if [[ -n "$_pid" && "$_pid" != "0" ]] && \
       [[ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:${PORT}/api/health" 2>/dev/null)" == "200" ]]; then
      _ready=1; break
    fi
    sleep 2
  done
  if (( _ready )); then _log "  App online and answering after $(( SECONDS - _t0 ))s."
  else _warn "  App not answering after ${_wait_s}s — continuing; the health check decides (exit 3 is retried)."; fi

  _log "[4b] Running cc-health-check.sh ..."
  HEALTH_JSON=""
  HEALTH_EXIT=0
  ATTEMPT=0

  while true; do
    ATTEMPT=$(( ATTEMPT + 1 ))
    HEALTH_EXIT=0
    _run_health_check HEALTH_JSON || HEALTH_EXIT=$?
    _log "  Health check attempt ${ATTEMPT}: exit ${HEALTH_EXIT}"

    if [[ $HEALTH_EXIT -eq 0 ]]; then
      break
    elif [[ $HEALTH_EXIT -eq 1 ]]; then
      _err "  Health check returned exit 1 (definitive NOT GREEN) on attempt ${ATTEMPT}."
      break
    elif [[ $HEALTH_EXIT -eq 3 ]]; then
      _unknown_receipt "$HEALTH_JSON" "$ATTEMPT" "$HEALTH_RETRIES"
      if [[ $ATTEMPT -ge $HEALTH_RETRIES ]]; then
        _err "  Health check returned exit 3 (UNKNOWN) on all ${HEALTH_RETRIES} attempts."
        break
      fi
      _warn "  Retrying in ${HEALTH_RETRY_WAIT}s ... (attempt ${ATTEMPT}/${HEALTH_RETRIES})"
      sleep "$HEALTH_RETRY_WAIT"
    else
      _err "  Health check returned unexpected exit ${HEALTH_EXIT}."
      HEALTH_EXIT=1
      break
    fi
  done
fi

###############################################################################
# ─── PHASE 5: VERDICT ────────────────────────────────────────────────────────
###############################################################################
_banner "Phase 5 — Verdict"

# PHASE-5 CWD (2026-09-18): Phase 2 moved this shell into the private candidate
# directory (cd "$RELEASE_DIR") and Phase 5 removes that directory. Every hook
# that runs afterwards from a deleted cwd breaks in ways that look unrelated:
# `pm2 save` died with "ENOENT: process.cwd failed" on EVERY box (so no box's
# process list was persisted by a deploy), the pm2-logrotate install reported
# "offline npm" because npm could not start, and install-watchdog-cc.sh printed
# getcwd errors. Return to the live app directory before any verdict-time hook.
cd "$APP_DIR" || _warn "  Could not return to ${APP_DIR} before Phase 5 hooks; pm2 save / log rotation may fail."

if [[ $HEALTH_EXIT -eq 0 ]]; then
  _ok "Deploy is GREEN on the complete candidate release."
  if [[ -n "${LIVE_NODE_MODULES_BACKUP:-}" && -d "$LIVE_NODE_MODULES_BACKUP" ]]; then
    rm -rf "$LIVE_NODE_MODULES_BACKUP" 2>/dev/null \
      && _ok "  Previous dependency tree removed after verified green promotion." \
      || _warn "Could not remove previous dependency tree: ${LIVE_NODE_MODULES_BACKUP}"
    LIVE_NODE_MODULES_BACKUP=""
    PREVIOUS_DEPS_BACKUP=""
  fi
  _ccbi_discard_candidate_release \
    && _ok "  Candidate preparation directory removed." \
    || true

  _log "[5] Persisting pm2 process list (pm2 save) so CC + cloudflared survive OOM/reboot ..."
  _pm2_save_out="$(pm2 save 2>&1)" \
    && _ok "  pm2 process list saved — CC app + cloudflared connector will auto-resurrect after restart/OOM." \
    || _warn "  pm2 save FAILED (rc=$?; pm2=$(command -v pm2 2>/dev/null || echo '?'); PM2_HOME=${PM2_HOME:-<unset>}) — process list NOT persisted. Output: $(printf '%s' "$_pm2_save_out" | tr '\n' ' ' | cut -c1-300). Run 'pm2 save' manually so this box survives a reboot."

  # ── The box keeps checking and repairing itself after this deploy ──────────
  # Both steps are BEST-EFFORT by design: neither may change the exit code of
  # an otherwise-green deploy. A failure here is a warning an operator can act
  # on, never a rollback.
  #
  # 1. pm2 log rotation. pm2 appends to ~/.pm2/logs forever; on a long-running
  #    box that is a disk-full incident in waiting, and disk-full takes the
  #    whole CC down. Idempotent: an already-correct box writes nothing.
  _log "[5] Ensuring pm2 log rotation is installed and pinned ..."
  oc_ensure_pm2_logrotate || _warn "  pm2 log rotation setup reported a problem — pm2 logs may grow unbounded on this box."

  _ccbi_clean_green_leftovers "$POST_BUILD_INVENTORY"
  _success_receipt "$HEALTH_JSON" "$BUILD_ID"
  _ccbi_archive_transaction_receipt "green" || _warn "Could not archive completed transaction receipt."

  # 2. The box watchdog's SCHEDULE, LAST: when the watchdog itself started this
  #    deploy, reloading its job once ended the deploy right here, with the
  #    cleanup and the receipt still open. scripts/watchdog-cc.sh is the only thing
  #    that can restart a command center that has stopped answering, and its
  #    header has documented "*/5 * * * *" for as long as it has existed —
  #    while nothing in this repo ever installed that schedule. Measured on the
  #    operator Mac: no crontab, no launchd job, its log untouched since
  #    2026-09-09. Installing it from the deploy is what makes "the system
  #    checks itself" true on every box instead of only where someone
  #    remembered. WATCHDOG_SELF_HEAL=1 enables only the bounded repairs
  #    watchdog-cc.sh already implements; this changes none of its repair logic.
  _log "[5] Installing the box watchdog schedule (scripts/install-watchdog-cc.sh) ..."
  _wd_args=(--port "$PORT" --pm2-app "$PM2_APP_NAME" --app-dir "$APP_DIR")
  [[ -n "$PUBLIC_URL_PROBE" ]] && _wd_args+=(--public-url "$PUBLIC_URL_PROBE")
  # The schedule pins the watchdog script's own path. update.sh's zero-downtime
  # path runs this script from a staged copy that is deleted afterwards, so
  # schedule the LIVE checkout's watchdog (now on the deployed revision).
  _wd_installer="${APP_DIR}/scripts/install-watchdog-cc.sh"
  [[ -f "$_wd_installer" ]] || _wd_installer="${SCRIPT_DIR}/install-watchdog-cc.sh"
  if bash "$_wd_installer" "${_wd_args[@]}"; then
    _ok "  Box watchdog scheduled — it checks this CC every 5 minutes and repairs the failures it is allowed to repair."
  else
    _warn "  Box watchdog schedule NOT installed (an older one that is still loaded, if the lines above say so, keeps running). With none, nothing out-of-process will restart this CC if it stops answering. Install it with: bash ${_wd_installer} --port ${PORT} --pm2-app ${PM2_APP_NAME}"
  fi
  exit 0

elif [[ $HEALTH_EXIT -eq 3 ]]; then
  # UNKNOWN retains both complete states: candidate artifact+dependencies live,
  # previous artifact+dependencies available for an explicit operator rollback.
  if ! _ccbi_set_transaction_phase UNKNOWN; then
    exit 3
  fi
  _warn "Deploy ended UNKNOWN after ${ATTEMPT} health-check attempts."
  _warn "The complete CANDIDATE artifact and dependency tree remain live."
  _warn "The complete PREVIOUS artifact and dependency tree remain retained for an explicit rollback."
  _warn "Operator must investigate. Automatic rollback is disabled on UNKNOWN."
  printf '\n%s╔══════════════════════════════════════════════════════════╗%s\n' "$YELLOW" "$RESET" >&2
  printf '%s║  ATOMIC DEPLOY — UNKNOWN (exit 3 after all retries)     ║%s\n' "$YELLOW" "$RESET" >&2
  printf '%s╚══════════════════════════════════════════════════════════╝%s\n' "$YELLOW" "$RESET" >&2
  printf '  Timestamp    : %s\n' "$(_ts)" >&2
  printf '  Attempts     : %s / %s\n' "$ATTEMPT" "$HEALTH_RETRIES" >&2
  printf '  App dir      : %s\n' "$APP_DIR" >&2
  printf '  Build ID     : %s\n' "${BUILD_ID:-unknown}" >&2
  printf '  Candidate deps: promoted\n' >&2
  printf '  Previous deps : %s\n' "${LIVE_NODE_MODULES_BACKUP:-not retained}" >&2
  printf '  Health JSON  :\n%s\n\n' "$HEALTH_JSON" >&2
  exit 3

else
  _err "Health check NOT GREEN (exit ${HEALTH_EXIT}). Executing explicit complete-release rollback ..."
  FAILED_HEALTH_JSON="$HEALTH_JSON"

  if [[ $ROLLBACK_EXISTS -eq 0 ]]; then
    _err "CRITICAL: No rollback artifact exists (.next.rollback not present)."
    _err "The complete candidate release remains live; dependencies were not partially restored."
    _rollback_receipt "$FAILED_HEALTH_JSON" "{\"green\":false,\"error\":\"no rollback artifact; complete candidate retained\"}" \
      "Health check exit ${HEALTH_EXIT}: NOT GREEN; no prior artifact available, so the complete candidate remains live"
    exit 1
  fi

  ROLLBACK_INVENTORY="(unattested)"
  if [[ -f "$ROLLBACK_DIR/build-inventory.json" ]]; then
    _rb_inv="$(_ccbi_json_field "$ROLLBACK_DIR/build-inventory.json" inventory_digest)"
    [[ -n "$_rb_inv" ]] && ROLLBACK_INVENTORY="$_rb_inv"
  fi

  # Prepare the prior artifact beside the live candidate first. A copy failure
  # leaves the complete candidate untouched.
  if ! _ccbi_set_transaction_phase ROLLING_BACK; then
    exit 1
  fi
  ROLLBACK_RESTORE_DIR="${APP_DIR}/.next.restore.$$"
  rm -rf "$ROLLBACK_RESTORE_DIR" 2>/dev/null || true
  if ! cp -r "$ROLLBACK_DIR" "$ROLLBACK_RESTORE_DIR" 2>/dev/null; then
    rm -rf "$ROLLBACK_RESTORE_DIR" 2>/dev/null || true
    _err "CRITICAL: Failed to prepare .next from rollback artifact!"
    _err "The complete candidate release remains live. Rollback artifact at: ${ROLLBACK_DIR}"
    _rollback_receipt "$FAILED_HEALTH_JSON" "{\"green\":false,\"error\":\"rollback preparation failed; complete candidate retained\"}" \
      "Health check NOT GREEN; rollback preparation FAILED — complete candidate retained"
    exit 1
  fi

  # Park the candidate artifact and move the prepared prior artifact into
  # place. Any interruption in this window restores the complete candidate.
  CANDIDATE_NEXT_PARK="${APP_DIR}/.next.candidate.$$"
  if ! _ccbi_set_transaction_phase ROLLING_BACK_ARTIFACT; then
    exit 1
  fi
  if ! mv "${APP_DIR}/.next" "$CANDIDATE_NEXT_PARK" 2>/dev/null; then
    rm -rf "$ROLLBACK_RESTORE_DIR" 2>/dev/null || true
    _err "CRITICAL: Failed to park the candidate artifact for rollback; complete candidate remains live."
    _rollback_receipt "$FAILED_HEALTH_JSON" "{\"green\":false,\"error\":\"candidate artifact park failed; complete candidate retained\"}" \
      "Health check NOT GREEN; rollback could not park the candidate — complete candidate retained"
    exit 1
  fi
  if ! mv "$ROLLBACK_RESTORE_DIR" "${APP_DIR}/.next" 2>/dev/null; then
    if _ccbi_recover_interrupted_rollback; then
      rm -rf "$ROLLBACK_RESTORE_DIR" 2>/dev/null || true
      _err "CRITICAL: Failed to install the prepared rollback artifact; complete candidate restored."
      _rollback_receipt "$FAILED_HEALTH_JSON" "{\"green\":false,\"error\":\"rollback artifact install failed; complete candidate restored\"}" \
        "Health check NOT GREEN; rollback artifact installation FAILED — complete candidate restored"
    else
      _err "CRITICAL: Failed to install the prepared rollback artifact AND candidate recovery FAILED."
      _rollback_receipt "$FAILED_HEALTH_JSON" "{\"green\":false,\"error\":\"rollback artifact install and candidate recovery failed\"}" \
        "Health check NOT GREEN; rollback artifact installation and candidate recovery FAILED — manual intervention required"
    fi
    exit 1
  fi



  _log "Restoring the previous dependency tree for the restored build ..."
  CANDIDATE_DEPS_PARK="${APP_DIR}/.node_modules.candidate.$$"
  if ! _ccbi_set_transaction_phase ROLLING_BACK_DEPS; then
    exit 1
  fi
  if ! _ccbi_restore_previous_dependencies keep-candidate-park; then
    if _ccbi_recover_interrupted_rollback; then
      _err "CRITICAL: Failed to restore previous dependencies; complete candidate restored."
      _rollback_receipt "$FAILED_HEALTH_JSON" "{\"green\":false,\"error\":\"dependency rollback failed; complete candidate restored\"}" \
        "Health check NOT GREEN; dependency rollback FAILED — complete candidate restored"
    else
      _err "CRITICAL: Failed to restore previous dependencies AND candidate recovery FAILED."
      _rollback_receipt "$FAILED_HEALTH_JSON" "{\"green\":false,\"error\":\"dependency rollback and candidate recovery failed\"}" \
        "Health check NOT GREEN; dependency rollback and candidate recovery FAILED — manual intervention required"
    fi
    exit 1
  fi


  # The receipt goes down BEFORE the switch. The live source tree stays on the
  # failed target, so cc-start serves the restored build only when this receipt
  # vouches for exactly that pair (PRES-046). Written after the switch, the
  # restored app was refused (exit 78), rollback health never went green, and
  # the box was left in ROLLBACK_VERIFY_FAILED, refusing every later deploy.
  # failed_target = the source tree that is LIVE after the rollback (promotion
  # fast-forwarded the worktree; the rollback restores only .next and
  # node_modules). cc-start verifies against that tree's digest, which can
  # differ from the frozen candidate's (inventory inputs the candidate copy does
  # not carry): binding the candidate digest was RECEIPT_STALE, exit 78, a loop.
  _RB_TARGET_INVENTORY="$(_ccbi_inventory_digest "$APP_DIR" 2>/dev/null)" || _RB_TARGET_INVENTORY=""
  [[ -n "$_RB_TARGET_INVENTORY" ]] || _RB_TARGET_INVENTORY="$PRE_BUILD_INVENTORY"
  _ccbi_write_rollback_state \
    "$APP_DIR" \
    "$ROLLBACK_INVENTORY" \
    "$_RB_TARGET_INVENTORY" \
    "${BUILD_ID:-unknown}" \
    "Health check exit ${HEALTH_EXIT} on target build ${BUILD_ID:-unknown}; rolled back to the prior complete release" \
    && _ok "  Rollback receipt written: ${APP_DIR}/.deploy-rollback-state.json (prior=${ROLLBACK_INVENTORY})" \
    || _err "  Failed to write rollback receipt — degraded state NOT recorded; startup guard will refuse the mismatch loudly."

  if ! _ccbi_set_transaction_phase ROLLBACK_SERVICE; then
    exit 1
  fi

  _log "Switching pm2 app onto the restored complete release ..."
  ROLLBACK_HEALTH_JSON=""
  ROLLBACK_HEALTH_EXIT=1
  ROLLBACK_SWITCH_OK=0
  if _ccbi_pm2_switch; then
    ROLLBACK_SWITCH_OK=1
    if ! _ccbi_set_transaction_phase ROLLBACK_HEALTH; then
      exit 1
    fi
    sleep 5
    _log "Re-running cc-health-check.sh on restored build ..."
    # Poll through the startup grace like the deploy's own health loop: a
    # restored app still booting answers exit 3, which is not a failed rollback.
    _rb_attempt=0
    while true; do
      _rb_attempt=$(( _rb_attempt + 1 ))
      ROLLBACK_HEALTH_EXIT=0
      _run_health_check ROLLBACK_HEALTH_JSON || ROLLBACK_HEALTH_EXIT=$?
      _log "  Rollback health check attempt ${_rb_attempt}: exit ${ROLLBACK_HEALTH_EXIT}"
      [[ $ROLLBACK_HEALTH_EXIT -eq 3 && $_rb_attempt -lt $HEALTH_RETRIES ]] || break
      sleep "$HEALTH_RETRY_WAIT"
    done
  else
    ROLLBACK_HEALTH_JSON="{\"green\":false,\"error\":\"rollback pm2 switch failed\"}"
    _err "CRITICAL: rollback restored the prior release but PM2 could not switch onto it."
  fi

  _rollback_receipt "$FAILED_HEALTH_JSON" "$ROLLBACK_HEALTH_JSON" \
    "Health check exit ${HEALTH_EXIT}: NOT GREEN on new build (BUILD_ID: ${BUILD_ID:-unknown}); complete prior-release rollback attempted"

  if [[ "$ROLLBACK_SWITCH_OK" -eq 1 && "$ROLLBACK_HEALTH_EXIT" -eq 0 ]]; then
    if ! _ccbi_set_transaction_phase ROLLED_BACK_VERIFIED; then
      exit 1
    fi
    rm -rf "$CANDIDATE_NEXT_PARK" "$CANDIDATE_DEPS_PARK" 2>/dev/null || true
    CANDIDATE_NEXT_PARK=""
    CANDIDATE_DEPS_PARK=""
    PREVIOUS_DEPS_BACKUP=""
    _ccbi_discard_candidate_release \
      && _ok "  Candidate preparation directory removed after verified rollback." \
      || true
    _ccbi_archive_transaction_receipt "rollback-complete" || true
    _warn "Rollback verified. Server is GREEN on the PRIOR complete release — AVAILABLE BUT DEGRADED (pending repair)."
    _warn "This is NOT a successful upgrade: health output separates availability from target freshness."
    _warn "Investigate the failing health-check JSON above before re-deploying."
  else
    if ! _ccbi_set_transaction_phase ROLLBACK_VERIFY_FAILED; then
      _err "Could not persist ROLLBACK_VERIFY_FAILED; retain the transaction receipt for manual recovery."
    fi
    _err "ALERT: ROLLBACK DID NOT COMPLETE. Prior release files were restored, but the restored service was not verified."
    _err "PM2 switch status: ${ROLLBACK_SWITCH_OK}; rollback health exit: ${ROLLBACK_HEALTH_EXIT}."
    _err "Operator must investigate immediately. Rollback material is retained."
  fi

  exit 1
fi
