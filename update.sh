#!/usr/bin/env bash
# ============================================================
#  BlackCEO Command Center — Updater
#  Fetches the latest release and deploys it through scripts/atomic-deploy.sh.
#  Zero-downtime path (clean fast-forward): the live code, node_modules and
#  build are untouched until the new release is built beside them and promoted.
#  Otherwise the merge path updates the live checkout in place. Backs up first.
#
#  ENV OVERRIDES — an explicit pin ALWAYS wins over autodetection. Each of
#  these is used verbatim when set, and the corresponding autodetection is
#  skipped entirely:
#    CC_APP_DIR        Command Center checkout to update. Skips the candidate
#                      scan below. Still validated (see "Resolve install
#                      location") — a pin that is NOT a Command Center checkout
#                      is a hard error, never a silent fall-back to a guess.
#    CC_PM2_APP_NAME   pm2 process name to restart (Step 5). Wins over the
#                      live pm2-port lookup and the fleet-canonical fallback.
#    CC_PORT           Port the live app serves on (Step 5). Wins over the
#                      built-in 4000 default and is passed to atomic-deploy.
#  Pinning all three is the supported way to update a box whose layout does
#  not match a documented fleet layout.
#    CC_MERGE_RECEIPTS Path of the remote merge-receipt bundle the fleet read
#                      FROM THE REMOTE for this promotion. When set, the
#                      target release's own verifier must prove it (Step 3c);
#                      when unset, this update claims no promotion and the
#                      guard says so instead of passing silently.
#    CC_MERGE_RECEIPT_CHECK=0  Bypass Step 3c for a receipt you have read.
# ============================================================

set -euo pipefail
SCRIPT_VERSION="1.2.1"
REPO_URL="https://github.com/trevorotts1/blackceo-command-center.git"
# Directory holding this script and the update-target registry beside it.
# Captured BEFORE the updater cd's into INSTALL_DIR, which may live anywhere.
UPDATE_SH_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CC_REGISTRY="$UPDATE_SH_DIR/config/update-target-registry.json"
LOG_FILE="/tmp/blackceo-cc-update-$(date +%Y%m%d-%H%M%S).log"
exec 1> >(tee -a "$LOG_FILE") 2>&1

step() { echo ""; echo "━━━ $1 ━━━"; }
success() { echo "  ✓ $1"; }
warn() { echo "  ⚠ $1"; }
# fatal also writes the machine-readable result (status FAILED). The shared
# update lease is released by the EXIT trap (_cc_exit_cleanup), AFTER any other
# EXIT cleanup such as restoring node_modules. The `type` guard keeps fatal
# usable before the helper exists (early failures, before the lock).
fatal() {
  echo "  ✗ ERROR: $1"
  if type _cc_write_result >/dev/null 2>&1; then _cc_write_result FAILED "$1" || true; fi
  exit 1
}

# ----------------------------------------------------------
# Detect install location
# ----------------------------------------------------------
# P1-07: an explicit caller (e.g. the onboarding repo's Sunday --update-only
# path, which already knows exactly which checkout it just pulled) can pin
# the install dir directly instead of relying on autodetection — same
# CC_APP_DIR convention scripts/atomic-deploy.sh and scripts/deploy.sh
# already use, so this script honors it too rather than inventing a new name.
#
# TRAP-2 (canary, operator Mac mini): detection used to accept ANY directory
# that merely CONTAINED a package.json, and took the first candidate that hit.
# `~/projects/command-center` is first in the list and DOES exist on the
# operator box — as a non-git DATA directory (mission-control.db plus db
# backups), not a checkout. Any decoy that happens to hold a package.json
# therefore shadows the real checkout, and the update runs against the wrong
# directory. Two separate weaknesses, both fixed here:
#   (a) "has a package.json" proves nothing about repo identity, and
#   (b) first-match-wins silently picks between multiple real checkouts.
#
# A directory now qualifies ONLY when ALL of these hold:
#   * it is the TOP LEVEL of a git worktree — not merely a path inside one.
#     (`~/clawd/projects/blackceo-command-center` is a subdirectory of the
#     `~/clawd` repo, whose origin IS this repo; a bare "is it git + does
#     origin match" test would wrongly accept it.)
#   * that worktree's `origin` remote resolves to this repo, compared by
#     normalized HOST + OWNER + REPOSITORY (see _cc_repo_id) so https / ssh /
#     with- or without-.git all match while a foreign host or owner does not.
#   * the app structure this updater actually drives is present: package.json
#     naming the app, next.config.mjs, ecosystem.config.cjs, src/, and
#     scripts/atomic-deploy.sh (Step 5 invokes that script from INSTALL_DIR).
# node_modules/ and .next/ are deliberately NOT required — Step 3 installs
# deps and Step 5 builds, so a pruned or freshly cloned checkout is valid.
#
# ZERO matches or MORE THAN ONE match is a hard failure. Guessing between two
# real checkouts is exactly how a box updates the copy nobody is serving.
CC_PKG_NAME="mission-control"
CC_REQUIRED_MARKERS=(
  "package.json"
  "next.config.mjs"
  "ecosystem.config.cjs"
  "src"
  "scripts/atomic-deploy.sh"
)

# Normalize a git remote to "host/owner/repo" and compare THAT, everywhere.
# The old basename-only slug accepted any host and any owner: a checkout whose
# origin was <foreign-host>/<foreign-owner>/blackceo-command-center passed the
# guard, and the updater then fetched and deployed from it (finding 34).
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

# Never echo a remote URL raw — an https remote can carry embedded
# credentials (https://user:token@host/...). Print the host onward only.
_cc_redact_url() {
  printf '%s' "$1" | sed -E 's#(://)[^/@]*@#\1***@#'
}

CC_EXPECTED_REPO_ID="$(_cc_repo_id "$REPO_URL")"

# Validate one candidate. Sets CC_CANDIDATE_PATH (physical path) on success,
# CC_CANDIDATE_REASON (why it was rejected) on failure. Returns 0/1.
# These are globals on purpose: a command substitution would run the function
# in a subshell and the rejection reason would be lost.
CC_CANDIDATE_PATH=""
CC_CANDIDATE_REASON=""
_cc_validate_checkout() {
  local cand="$1"
  local phys top top_phys origin_url repo_id marker
  CC_CANDIDATE_PATH=""
  CC_CANDIDATE_REASON=""

  if [ ! -d "$cand" ]; then
    CC_CANDIDATE_REASON="no such directory"
    return 1
  fi
  phys=$(cd "$cand" 2>/dev/null && pwd -P) || phys=""
  if [ -z "$phys" ]; then
    CC_CANDIDATE_REASON="directory exists but is not readable"
    return 1
  fi
  if ! command -v git >/dev/null 2>&1; then
    CC_CANDIDATE_REASON="git is not installed on this box — cannot verify any checkout"
    return 1
  fi
  top=$(git -C "$phys" rev-parse --show-toplevel 2>/dev/null) || top=""
  if [ -z "$top" ]; then
    CC_CANDIDATE_REASON="not a git repository (plain directory or decoy)"
    return 1
  fi
  top_phys=$(cd "$top" 2>/dev/null && pwd -P) || top_phys="$top"
  if [ "$top_phys" != "$phys" ]; then
    CC_CANDIDATE_REASON="not a checkout root — it is a subdirectory of the git repo at $top_phys"
    return 1
  fi
  origin_url=$(git -C "$phys" config --get remote.origin.url 2>/dev/null) || origin_url=""
  if [ -z "$origin_url" ]; then
    CC_CANDIDATE_REASON="git repo has no 'origin' remote"
    return 1
  fi
  repo_id="$(_cc_repo_id "$origin_url")"
  if [ "$repo_id" != "$CC_EXPECTED_REPO_ID" ]; then
    CC_CANDIDATE_REASON="origin remote is a different repo (got '${repo_id:-unparseable}', expected '$CC_EXPECTED_REPO_ID')"
    return 1
  fi
  for marker in "${CC_REQUIRED_MARKERS[@]}"; do
    if [ ! -e "$phys/$marker" ]; then
      CC_CANDIDATE_REASON="Command Center repo, but the app structure is incomplete — missing $marker"
      return 1
    fi
  done
  if ! grep -Eq "\"name\"[[:space:]]*:[[:space:]]*\"${CC_PKG_NAME}\"" "$phys/package.json" 2>/dev/null; then
    CC_CANDIDATE_REASON="package.json is not the Command Center app (expected \"name\": \"${CC_PKG_NAME}\")"
    return 1
  fi
  CC_CANDIDATE_PATH="$phys"
  return 0
}

INSTALL_DIR=""
INSTALL_DIR_SOURCE=""

# 1. Explicit pin. Validated, and a bad pin is FATAL: silently falling through
#    to autodetection would hide the operator's mistake behind a guess.
if [ -n "${CC_APP_DIR:-}" ]; then
  if _cc_validate_checkout "$CC_APP_DIR"; then
    INSTALL_DIR="$CC_CANDIDATE_PATH"
    INSTALL_DIR_SOURCE="CC_APP_DIR pin"
  else
    fatal "CC_APP_DIR is set to '$CC_APP_DIR' but that is not a Command Center checkout: ${CC_CANDIDATE_REASON}. Refusing to update an unvalidated directory. Fix the pin or unset CC_APP_DIR to autodetect."
  fi
fi

# 2. Autodetection. The canonical layout used fleet-wide by every other
# install/runtime script in this repo (scripts/atomic-deploy.sh's DB-resolve
# list, scripts/watchdog-cc.sh, scripts/seed-workspaces.py,
# scripts/install/mac-mini-bootstrap.sh, scripts/install/vps-docker-bootstrap.sh,
# and the onboarding repo's INSTALL.md clone target) is `~/projects/command-center`
# on Mac and `/data/projects/command-center` on VPS Docker boxes — list those
# FIRST. The older paths below never matched any documented install layout in
# this repo; they are kept only as a last-resort fallback for a box that was
# hand-installed off the documented path, so this autodetect can never regress
# a box that happened to depend on the old list. Order no longer decides the
# winner — every candidate is validated and exactly one must survive — but it
# is preserved so the "checked" list reads in the documented priority.
if [ -z "$INSTALL_DIR" ]; then
  # Registry-driven coverage: config/update-target-registry.json states which
  # installed roots this repository actually ships and which legacy layouts it
  # still tolerates. When readable it IS the candidate list, so a new
  # documented layout is a registry edit rather than a script edit on every
  # box. The built-in list below is the standalone fallback.
  CANDIDATES=()
  CC_REG_CANDIDATES=""
  if [ -n "${UPDATE_SH_DIR:-}" ] && [ -f "$CC_REGISTRY" ] && command -v python3 >/dev/null 2>&1; then
    CC_REG_CANDIDATES=$(python3 -I - "$CC_REGISTRY" <<'PYREG'
import json, os, sys
try:
    with open(sys.argv[1]) as fh:
        reg = json.load(fh)
except Exception:
    sys.exit(0)
home = os.path.expanduser("~")
for root in reg.get("install_roots") or []:
    p = root.get("path", "") if isinstance(root, dict) else str(root)
    if not p:
        continue
    print(p.replace("~", home, 1) if p.startswith("~") else p)
PYREG
    ) || CC_REG_CANDIDATES=""
  fi
  if [ -n "$CC_REG_CANDIDATES" ]; then
    while IFS= read -r c; do
      [ -n "$c" ] && CANDIDATES+=("$c")
    done <<< "$CC_REG_CANDIDATES"
  else
    CANDIDATES=(
      "$HOME/projects/command-center"
      "/data/projects/command-center"
      "$HOME/command-center/app"
      "$HOME/clawd/projects/blackceo-command-center"
      "/data/clawd/projects/blackceo-command-center"
      "$HOME/blackceo-command-center"
      "/data/blackceo-command-center"
    )
  fi
  CC_VALIDATED=()
  CC_REJECTED=()
  for c in "${CANDIDATES[@]}"; do
    if _cc_validate_checkout "$c"; then
      # Dedupe on the PHYSICAL path: two candidates that are symlinked
      # aliases of one checkout are one install, not an ambiguity.
      cc_dup=0
      if [ "${#CC_VALIDATED[@]}" -gt 0 ]; then
        for v in "${CC_VALIDATED[@]}"; do
          if [ "$v" = "$CC_CANDIDATE_PATH" ]; then cc_dup=1; break; fi
        done
      fi
      if [ "$cc_dup" -eq 0 ]; then
        CC_VALIDATED+=("$CC_CANDIDATE_PATH")
      fi
    elif [ -e "$c" ]; then
      # Only report paths that actually exist — a list of absent paths is noise.
      CC_REJECTED+=("$c — $CC_CANDIDATE_REASON")
    fi
  done

  if [ "${#CC_VALIDATED[@]}" -eq 0 ]; then
    echo "  Candidate paths checked, in order:"
    for c in "${CANDIDATES[@]}"; do echo "    - $c"; done
    if [ "${#CC_REJECTED[@]}" -gt 0 ]; then
      echo "  Paths that exist but were REJECTED:"
      for r in "${CC_REJECTED[@]}"; do echo "    - $r"; done
    else
      echo "  None of the candidate paths exist on this box."
    fi
    fatal "No validated Command Center checkout found. Nothing was changed. Re-run with the install pinned explicitly, e.g. CC_APP_DIR=/path/to/checkout CC_PM2_APP_NAME=<pm2 name> CC_PORT=<port> bash update.sh"
  fi

  if [ "${#CC_VALIDATED[@]}" -gt 1 ]; then
    echo "  Validated Command Center checkouts found:"
    for v in "${CC_VALIDATED[@]}"; do
      cc_head=$(git -C "$v" rev-parse --short HEAD 2>/dev/null || echo "unknown")
      cc_ver="unknown"
      if [ -f "$v/version" ]; then
        cc_ver=$(tr -d '[:space:]' < "$v/version" 2>/dev/null || echo "unknown")
      fi
      echo "    - $v  (HEAD $cc_head, version ${cc_ver:-unknown})"
    done
    fatal "Ambiguous install location: ${#CC_VALIDATED[@]} directories validate as Command Center checkouts. Refusing to guess which one this box serves — updating the wrong copy is silent and hard to undo. Nothing was changed. Re-run with the live one pinned: CC_APP_DIR=<path from the list above> CC_PM2_APP_NAME=<pm2 name> CC_PORT=<port> bash update.sh"
  fi

  INSTALL_DIR="${CC_VALIDATED[0]}"
  INSTALL_DIR_SOURCE="autodetect (exactly one candidate validated)"
fi

# Belt-and-braces: neither branch above may fall through empty. If one ever
# does, stop here rather than cd'ing to the current working directory.
if [ -z "$INSTALL_DIR" ]; then
  fatal "Command Center install location did not resolve. Cannot update."
fi
success "Found install at: $INSTALL_DIR"
echo "    source: $INSTALL_DIR_SOURCE"
echo "    origin: $(_cc_redact_url "$(git -C "$INSTALL_DIR" config --get remote.origin.url 2>/dev/null || echo unknown)")"
if [ -z "${CC_APP_DIR:-}" ]; then
  echo "    (autodetected — set CC_APP_DIR to pin this box explicitly)"
fi

cd "$INSTALL_DIR"

# ----------------------------------------------------------
# Shared box update lock + machine-readable result (auto-update contract)
# ----------------------------------------------------------
# Tuesday/Friday/Sunday auto-update and the operator fleet roll serialize on ONE
# lease file (default /tmp/openclaw-update.lock; override OPENCLAW_UPDATE_LEASE).
# The helper is the onboarding repo's scripts/box-update-lock.sh, delivered to
# <openclaw root>/scripts/ on every box and SOURCED here, never copied.
#   - launched by the auto-update run (run-full-install.sh --update-only or
#     atomic-deploy.sh): the lease is inherited from the live ancestor, so the
#     update proceeds with no re-acquire;
#   - run standalone while another writer holds it: refuse, change NOTHING, exit
#     75 (DEFERRED). Waiting and retrying belong to the caller, not to this script.
# A box whose onboarding helper has not been delivered yet cannot be serialized;
# that is warned about and the run proceeds (the helper arrives with the update).
#
# Result: one line `CC_UPDATE_RESULT {json}` on stdout and, when
# CC_UPDATE_RESULT_FILE is set, the same JSON in that file. Schema
# cc-update-result/1: status CURRENT|UPDATED|DEFERRED|FAILED, version before and
# after, commit before and after, detail. The auto-update beacon reads it for
# versions.command_center. Exit codes: 0 done, 75 deferred, anything else failed.
CC_RESULT_WRITTEN=0
CC_HEALTH_UNKNOWN=0
# The scheduled auto-update names its run auto-update-<UTC>-<pid> and exports it
# as BFX_LOCK_RUN_ID. Under it the client gets only the 2:15 notice and the
# cancel reply, so the AGENTS.md note must not tell the agent to message the owner.
CC_AUTO_UPDATE=0
case "${BFX_LOCK_RUN_ID:-}" in auto-update-*) CC_AUTO_UPDATE=1 ;; esac
CC_RESULT_BEFORE="$(tr -d '[:space:]' < version 2>/dev/null || true)"
CC_RESULT_COMMIT_BEFORE="$(git rev-parse HEAD 2>/dev/null || true)"

_cc_json_escape() {
  printf '%s' "$1" | python3 -c 'import json,sys; sys.stdout.write(json.dumps(sys.stdin.read())[1:-1])' 2>/dev/null \
    || printf '%s' "$1" | tr -d '"\\\n\r'
}

# $1 status  $2 detail (optional). Never fails the caller.
_cc_write_result() {
  local status="$1" detail="${2:-}" after commit_after json
  after="$(tr -d '[:space:]' < "$INSTALL_DIR/version" 2>/dev/null || true)"
  commit_after="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || true)"
  json="$(printf '{"schema":"cc-update-result/1","status":"%s","before":"%s","after":"%s","commit_before":"%s","commit_after":"%s","detail":"%s"}' \
    "$status" "$(_cc_json_escape "$CC_RESULT_BEFORE")" "$(_cc_json_escape "$after")" \
    "$(_cc_json_escape "$CC_RESULT_COMMIT_BEFORE")" "$(_cc_json_escape "$commit_after")" \
    "$(_cc_json_escape "$detail")")"
  CC_RESULT_WRITTEN=1
  echo "CC_UPDATE_RESULT $json"
  if [ -n "${CC_UPDATE_RESULT_FILE:-}" ]; then
    printf '%s\n' "$json" > "$CC_UPDATE_RESULT_FILE" 2>/dev/null || true
  fi
  return 0
}

# Single EXIT cleanup: every EXIT trap in this script ends by calling it, so the
# lock is always released LAST. An abort nobody reported (set -e) still yields a
# FAILED result line.
_cc_exit_cleanup() {
  local rc="${1:-0}"
  if [ "$CC_RESULT_WRITTEN" -ne 1 ] && [ "$rc" -ne 0 ] && [ "$rc" -ne 75 ]; then
    _cc_write_result FAILED "update.sh aborted (exit $rc)" || true
  fi
  if type box_update_lock_release >/dev/null 2>&1; then box_update_lock_release || true; fi
  return 0
}
trap '_cc_exit_cleanup $?' EXIT

_cc_lock_lib=""
if [ -n "${CC_BOX_UPDATE_LOCK_LIB:-}" ]; then
  _cc_lock_lib="$CC_BOX_UPDATE_LOCK_LIB"
else
  for _c in "${OPENCLAW_ROOT_DIR:-}/scripts/box-update-lock.sh" \
            "/data/.openclaw/scripts/box-update-lock.sh" \
            "$HOME/.openclaw/scripts/box-update-lock.sh"; do
    [ -f "$_c" ] && { _cc_lock_lib="$_c"; break; }
  done
fi
if [ -n "$_cc_lock_lib" ] && [ -f "$_cc_lock_lib" ]; then
  # shellcheck source=/dev/null
  . "$_cc_lock_lib"
  set +e
  box_update_lock_acquire "${OPENCLAW_UPDATE_LEASE:-/tmp/openclaw-update.lock}" \
    "cc-update-$(date -u +%Y%m%dT%H%M%SZ)-$$" "cc-update" "$INSTALL_DIR"
  CC_LOCK_RC=$?
  set -e
  case "$CC_LOCK_RC" in
    0) success "Shared box update lock held (or inherited from the auto-update run)" ;;
    3)
      echo "  ⚠ Another updater owns this box. Nothing was changed."
      _cc_write_result DEFERRED "another updater holds the box update lock"
      exit 75
      ;;
    *) fatal "Could not take the shared box update lock (rc $CC_LOCK_RC) — refusing to update without it. Nothing was changed." ;;
  esac
else
  warn "box-update-lock.sh not found under the OpenClaw root — this run cannot be serialized against other updaters. Continuing; the onboarding update delivers the helper."
fi

# ----------------------------------------------------------
# Approved-target enforcement
# ----------------------------------------------------------
# CC_UPDATE_TARGET pins ONE main commit for a fleet roll. EVERY update path
# must either use that commit or refuse: converging to moving `main` deploys a
# commit the roll has not approved (or skips one it requires). Required is
# opt-in — the registry's update_paths entries, or CC_REQUIRE_APPROVED_TARGET=1
# on this box — because the fleet-wide decision is not made yet. When required
# and no target was supplied, refuse with a named reason code and change
# nothing; never fall back to the default branch.
CC_UPDATE_TARGET="${CC_UPDATE_TARGET:-}"
CC_REQUIRE_APPROVED_TARGET="${CC_REQUIRE_APPROVED_TARGET:-}"
CC_TARGET_POLICY="optional"
if [ -n "$CC_REQUIRE_APPROVED_TARGET" ] && [ "$CC_REQUIRE_APPROVED_TARGET" != "0" ]; then
  CC_TARGET_POLICY="required"
elif [ -f "$CC_REGISTRY" ] && command -v python3 >/dev/null 2>&1; then
  CC_TARGET_POLICY=$(python3 -I - "$CC_REGISTRY" <<'PYREG'
import json, sys
try:
    with open(sys.argv[1]) as fh:
        reg = json.load(fh)
except Exception:
    print("optional"); sys.exit(0)
for path in reg.get("update_paths") or []:
    if isinstance(path, dict) and path.get("requires_approved_target") is True:
        print("required"); sys.exit(0)
print("optional")
PYREG
  ) || CC_TARGET_POLICY="optional"
fi
if [ "$CC_TARGET_POLICY" = "required" ] && [ -z "$CC_UPDATE_TARGET" ]; then
  fatal "REFUSED [CC_UPDATE_TARGET_REQUIRED] this box requires an approved target, but CC_UPDATE_TARGET is unset. Every update path (zero-downtime, merge fallback, and the update check) is required to deploy a specific approved commit, and none may fall back to the moving default branch. Nothing was changed. Set CC_UPDATE_TARGET to the roll's commit SHA and re-run."
fi
if [ -n "$CC_UPDATE_TARGET" ]; then
  success "Approved target: $CC_UPDATE_TARGET (policy: $CC_TARGET_POLICY)"
else
  warn "No approved target set (policy: $CC_TARGET_POLICY) — this box will follow the default branch."
fi

# Node runtime preflight — before backup pruning or checkout mutations.
#
# ISSUE-09. This gate used to run a bare `node --version` against the declared
# range, and that is how a box ended up running the app on one node while its
# cron and update shells used another: `npm ci` and postinstall's
# `npm rebuild better-sqlite3` compiled the native module for whichever node
# the UPDATE SHELL happened to resolve, pm2 then loaded it under the node the
# SERVER was on, and better-sqlite3 threw NODE_MODULE_VERSION on every boot.
#
# The defect is DRIFT between those two nodes, not the version of either. An
# earlier revision of this file tried to fix it by requiring major 24, which
# measured against the live fleet would have refused updates on most boxes:
# two client machines and the operator Mac run v26.7.0 or v26.8.1 with no
# node@24 installed at all. Locking the majority of the fleet out of updating
# is not a fix.
#
# So this gate now does two separate things, in the right order:
#
#   IDENTITY  scripts/lib/node-runtime.sh resolves the ONE node this box uses,
#             preferring the node recorded in the served artifact's manifest
#             and then the node the live pm2 process runs on, so an update
#             rebuilds with the same binary that produced what is on disk.
#             That resolved binary is exported as CC_NODE_BIN and leads PATH,
#             so `npm ci` and its lifecycle scripts compile against the node
#             the server will actually exec.
#
#   SUPPORT   the RESOLVED node is then checked against package.json engines.
#             Checking the resolved node rather than ambient `node` is the
#             point: the thing that must be supported is the thing that will
#             build and run the app.
_cc_require_supported_node() {
  local version major minor resolver resolved
  # ${INSTALL_DIR:-.} rather than $INSTALL_DIR: this whole section is extracted
  # and executed on its own by tests/unit/update-locked-dependencies.test.ts,
  # where INSTALL_DIR is unset and `set -u` would abort before a single
  # assertion ran. In the real updater INSTALL_DIR is always resolved above.
  resolver="${INSTALL_DIR:-.}/scripts/lib/node-runtime.sh"

  # ── IDENTITY ──────────────────────────────────────────────────────────────
  CC_NODE_BIN=""
  if [ -f "$resolver" ]; then
    if resolved=$(bash "$resolver"); then
      CC_NODE_BIN="$resolved"
    else
      fatal "No usable node binary found (see the resolver output above). Install Node, or set CC_NODE_BIN to an absolute path; nothing was changed."
    fi
  else
    # The checkout predates the resolver (first update onto this release).
    # Ambient node is the only identity available, and it is still checked
    # against the declared range below.
    command -v node >/dev/null 2>&1 \
      || fatal "Node.js is missing. Install a supported Node before updating; nothing was changed."
    CC_NODE_BIN="$(command -v node)"
  fi
  export CC_NODE_BIN

  # Lead PATH with the runtime directory ONLY when PATH would otherwise find a
  # different node. That directory also holds an npm, so an unconditional
  # prepend overrides whatever npm PATH deliberately pointed at, and when the
  # resolved node is already the one PATH finds, rewriting PATH can only do
  # harm. Same rule as scripts/atomic-deploy.sh.
  if [ "$(command -v node 2>/dev/null || true)" != "$CC_NODE_BIN" ]; then
    export PATH="$(dirname "$CC_NODE_BIN"):$PATH"
  fi

  # ── SUPPORT: the RESOLVED node against package.json engines ───────────────
  # Keep this rule aligned with the engines field
  # (^20.19.0 || ^22.13.0 || >=24). It cannot read package.json here: the
  # updater also handles fresh/pruned checkouts, and npm ci below additionally
  # enforces the engine declarations of the newly merged lockfile.
  version=$("$CC_NODE_BIN" --version 2>/dev/null) \
    || fatal "Cannot read the version of $CC_NODE_BIN. Install a supported Node before updating; nothing was changed."
  if [[ "$version" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
    major=$((10#${BASH_REMATCH[1]}))
    minor=$((10#${BASH_REMATCH[2]}))
    if [ "$major" -ge 24 ] \
      || { [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; } \
      || { [ "$major" -eq 20 ] && [ "$minor" -ge 19 ]; }; then
      success "Node runtime: $CC_NODE_BIN ($version, module ABI $("$CC_NODE_BIN" -p process.versions.modules 2>/dev/null || echo unknown))"
      return 0
    fi
  fi
  fatal "Unsupported Node.js $version at $CC_NODE_BIN. This release requires ^20.19.0 || ^22.13.0 || >=24. Install a supported Node before updating; nothing was changed."
}
_cc_require_supported_node
# End Node runtime preflight

# ----------------------------------------------------------
# Backup retention + disk pre-check (OPENCLAW-BACKUP-RETENTION-V1)
# ----------------------------------------------------------
# Sourced from the checkout we are about to update — resolved AFTER
# INSTALL_DIR so this still works when update.sh itself was curl-piped and
# ${BASH_SOURCE[0]} is not a real path. If the library is genuinely absent
# (pre-retention checkout being updated for the first time) we do NOT fail the
# update — we fall back to defining no-ops so the old, unbounded-but-working
# behaviour is preserved for exactly one run; the update then installs the
# library and every run after this one prunes.
_CC_RETENTION_LIB=""
for _c in "$INSTALL_DIR/scripts/lib/backup-retention.sh" \
          "$(dirname "${BASH_SOURCE[0]}")/scripts/lib/backup-retention.sh"; do
  if [ -f "$_c" ]; then _CC_RETENTION_LIB="$_c"; break; fi
done
if [ -n "$_CC_RETENTION_LIB" ]; then
  # shellcheck source=scripts/lib/backup-retention.sh
  source "$_CC_RETENTION_LIB"
  success "Backup retention library: $_CC_RETENTION_LIB"
else
  warn "scripts/lib/backup-retention.sh not found in this checkout — backups will NOT be pruned this run (the update installs it; the next run prunes)."
  oc_backup_size_kb() { echo 0; }
  oc_backup_precheck_disk() { return 0; }
  oc_backup_prune() { return 0; }
fi

# ----------------------------------------------------------
# Backup
# ----------------------------------------------------------
step "Step 1: Backup"
# >>> cc_persist_root (FXCC-1 / D22; same text in scripts/weekly-cleanup.sh)
# Contabo: only the OpenClaw root is a mounted volume; $HOME (/home/node) is the
# container layer and is wiped on every recreate. Prints the OpenClaw root when
# it is a mount point and $HOME is not; fails everywhere else (Mac has no
# `mountpoint`; Hostinger's root is a plain folder inside the /data volume), so
# those platforms keep their existing paths.
cc_persist_root() {
  local r
  for r in "${OPENCLAW_ROOT:-}" /data/.openclaw "$HOME/.openclaw"; do
    [ -n "$r" ] && [ -d "$r" ] || continue
    command -v mountpoint >/dev/null 2>&1 || return 1
    if mountpoint -q "$r" && ! mountpoint -q "$HOME"; then printf '%s' "$r"; return 0; fi
    return 1
  done
  return 1
}
# <<< cc_persist_root
if _CC_PERSIST="$(cc_persist_root)"; then
  BACKUP_BASE="$_CC_PERSIST/backups/blackceo-cc-backups"
elif [ -d "/data/.openclaw" ]; then
  BACKUP_BASE="$HOME/blackceo-cc-backups"
else
  BACKUP_BASE="$HOME/Downloads/blackceo-cc-backups"
fi
BACKUP_DIR="$BACKUP_BASE/cc-backup-$(date +%Y%m%d-%H%M%S)"

# Pre-check disk BEFORE copying a byte. src/ + config/ is the bulk; measure it
# rather than guessing. A half-copied cc-backup-<ts> is worse than a refusal,
# and a loud early failure beats a confusing late one.
_CC_BACKUP_KB=0
for _p in src config version package.json package-lock.json CHANGELOG.md ecosystem.config.cjs; do
  [ -e "$_p" ] || continue
  _CC_BACKUP_KB=$(( _CC_BACKUP_KB + $(oc_backup_size_kb "$_p") ))
done
oc_backup_precheck_disk "$BACKUP_DIR" "$_CC_BACKUP_KB" "Command Center pre-update backup" \
  || fatal "Not enough free disk for the pre-update backup (details above). Nothing was changed."

mkdir -p "$BACKUP_DIR"

# Backup the critical files (not node_modules — too big)
for f in version package.json package-lock.json CHANGELOG.md ecosystem.config.cjs; do
  [ -f "$f" ] && cp "$f" "$BACKUP_DIR/" 2>/dev/null || true
done
if [ -d "src" ]; then
  cp -r src "$BACKUP_DIR/" 2>/dev/null || true
fi
if [ -d "config" ]; then
  cp -r config "$BACKUP_DIR/" 2>/dev/null || true
fi
success "Backup: $BACKUP_DIR"

# RETENTION: $BACKUP_BASE used to grow one cc-backup-<ts> tree per update
# forever. Prune to the newest N now that THIS run's backup is on disk — never
# before it, and never this run's own directory.
oc_backup_prune "$BACKUP_BASE" "cc-backup-" "$BACKUP_DIR"

# ----------------------------------------------------------
# Capture current version
# ----------------------------------------------------------
OLD_VERSION=""
[ -f version ] && OLD_VERSION=$(tr -d '[:space:]' < version)
success "Current version: ${OLD_VERSION:-unknown}"

# ----------------------------------------------------------
# Steps shared by the zero-downtime path and the merge path
# ----------------------------------------------------------
# The database the SERVER serves, resolved the same way ecosystem.config.cjs
# resolves it — the same three tiers, in the same order:
#   1. an exported DATABASE_PATH (pm2 restart --update-env carries it in)
#   2. DATABASE_PATH parsed out of <INSTALL_DIR>/.env.local
#      (a relative value anchors on INSTALL_DIR, never on the caller's cwd)
#   3. <INSTALL_DIR>/../data/mission-control.db (path.join's spelling; path
#      parity compares resolved paths, so the ".." is harmless)
# FAIL-CLOSED on a tier-1 value that is not absolute: ecosystem.config.cjs
# feeds process.env.DATABASE_PATH to the app VERBATIM (line 69 — it never
# refuses a relative value), so the served file cannot be named reliably.
# Print nothing and let the caller skip the sync rather than fall through to a
# lower tier and seed a database the board never reads (finding 36's exact
# failure mode). Prints the path, or nothing when INSTALL_DIR is unset or the
# served database is unresolvable.
cc_resolve_live_db() {
  local v="" d=""
  if [ -z "$INSTALL_DIR" ]; then return 0; fi
  v="${DATABASE_PATH:-}"
  if [ -n "$v" ]; then
    case "$v" in
      /*) printf '%s\n' "$v"; return 0 ;;
    esac
    warn "DATABASE_PATH=${v} is not absolute -- cannot name the served database; departments sync SKIPPED." >&2
    return 0
  fi
  d="$INSTALL_DIR"
  if [ -f "$d/.env.local" ]; then
    # Mirror __ccDbPathFromEnvLocal() (ecosystem.config.cjs:48-68) EXACTLY.
    # Any drift here names a file the app never opens, and the parity gate in
    # cc_sync_departments then turns that box into a permanent false skip:
    #   first matching line only (an empty first match must NOT promote a later
    #   line); trim; strip a whitespace-introduced "# ..." inline comment;
    #   trim; drop quotes ONLY when the value starts and ends with the same
    #   quote (an unpaired quote stays literal; a lone quote slices to empty,
    #   i.e. no value, exactly like the app's v.slice(1, -1)); trim; empty ->
    #   fall through to the tier-3 default below.
    # `|| true` on each substitution: `head -n 1` closes the pipe early, so a
    # SIGPIPE out of sed trips `set -euo pipefail` and would abort the WHOLE
    # updater mid-run (both cc_sync_departments call sites are bare commands)
    # instead of falling through to the tier-3 default. stdout captured here
    # is the first match either way.
    v=$(sed -n -E 's/^[[:blank:]]*(export[[:blank:]]+)?DATABASE_PATH[[:blank:]]*=[[:blank:]]*//p' "$d/.env.local" | head -n 1) || true
    v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
    v=$(printf '%s' "$v" | sed -E 's/[[:space:]]+#.*$//') || true
    v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
    case "$v" in
      \"*\") v="${v#\"}"; v="${v%\"}" ;;
      \'*\') v="${v#\'}"; v="${v%\'}" ;;
      \"|\')  v="" ;;
    esac
    v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
    if [ -n "$v" ]; then
      case "$v" in
        /*) printf '%s\n' "$v" ;;
        *)  printf '%s\n' "${d}/${v}" ;;
      esac
      return 0
    fi
  fi
  printf '%s\n' "${d}/../data/mission-control.db"
}

# U133 -- merge-additive departments sync, update-flow. The onboarding flow
# populates departments.json once during initial setup, but a CC update that
# ships new department definitions (or upstream changes to existing departments)
# leaves the old per-box file untouched until the next full onboarding reconcile
# -- which may never happen on an already-provisioned box. Run
# sync-departments-from-build-state.py with --merge so new departments are added
# and existing ones updated in place, while any custom departments the box owner
# has added manually are preserved. Best-effort: the script exits 0 when no ZHC
# build-state is available (a fresh box that hasn't run Skill 23 yet), so the
# update never fails because departments aren't found.
cc_sync_departments() {
  step "Step 3: Sync departments from build-state (merge-additive)"
  local sync="$INSTALL_DIR/scripts/sync-departments-from-build-state.py"
  local resolver="$INSTALL_DIR/shared-utils/resolve_db.py"
  local live_db="" parity_detail=""
  if [ ! -f "$sync" ]; then
    warn "sync-departments-from-build-state.py not found in the updated checkout -- departments file was NOT synced."
    return 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    warn "python3 not found -- cannot run departments sync; departments file was NOT synced."
    return 0
  fi
  # FINDING 36: the sync used to run with no --db, so the shared resolver chose
  # the first EXISTING layout candidate. The update could then write one
  # database, report success, and leave the board serving another. Resolve the
  # served database ONCE here with ecosystem.config.cjs's own tiers, pass it
  # explicitly, and require the resolver to agree before opening anything.
  live_db="$(cc_resolve_live_db)"
  if [ -z "$live_db" ]; then
    warn "Could not resolve this box's database path -- departments sync SKIPPED (a guessed path could write a database the board never reads)."
    return 0
  fi
  if [ ! -f "$live_db" ]; then
    warn "No database at ${live_db} yet -- departments sync SKIPPED (nothing to seed; a fresh install seeds on first boot)."
    return 0
  fi
  # No resolver, no proof of which file the server reads -> no sync. Syncing
  # without the parity gate is the pre-finding-36 behaviour, not a fallback.
  if [ ! -f "$resolver" ]; then
    warn "shared-utils/resolve_db.py missing from the updated checkout -- cannot prove which database the server serves; departments file was NOT synced."
    return 0
  fi
  if ! parity_detail=$(python3 "$resolver" --verify-parity --app-db "$live_db" 2>&1); then
    warn "$parity_detail"
    warn "Refusing to sync a database the server may not read. Set DATABASE_PATH (and .env.local) to the served file, then re-run."
    return 0
  fi
  if python3 "$sync" --merge --db "$live_db"; then
    success "Departments synced from build-state (merge-additive) into ${live_db}"
  else
    warn "Departments sync exited non-zero -- dashboard will use the pre-update departments file."
  fi
}

# OpenClaw wire-contract guard (runs BEFORE anything is installed or built).
# Every gateway call in src/lib/openclaw/client.ts is written against an
# unversioned, undocumented contract that lives only inside the installed
# `openclaw` package. When upstream renames a field, drops a handler or
# re-shapes a result, NOTHING in this repo fails: the call still compiles, still
# type-checks, still ships, and then returns the wrong thing forever at runtime.
# Three live defects were found that way on one box -- sessions.list returning an
# envelope the client read as an array, sessions.send being sent the wrong field
# names, and sessions.history having no handler at all.
#
# So the contract is checked against the openclaw ACTUALLY INSTALLED ON THIS BOX,
# before npm ci / migrations / build / restart -- where a failure costs a
# refusal instead of a silently wrong dashboard. It names the contract that broke.
# $1 is the checker of the release being deployed.
#
# Set OPENCLAW_CONTRACT_CHECK=0 to bypass (an emergency deploy against a gateway
# you have already reasoned about). Skipped, loudly, when no openclaw is
# installed: a box with no gateway has no contract to break.
cc_contract_check() {
  local check="$1"
  if [ "${OPENCLAW_CONTRACT_CHECK:-1}" = "0" ]; then
    warn "OPENCLAW_CONTRACT_CHECK=0 -- gateway wire contract NOT verified for this update."
  elif [ ! -f "$check" ]; then
    warn "scripts/openclaw-contract-check.mjs not found in the updated checkout -- gateway wire contract was NOT verified."
  elif ! command -v openclaw >/dev/null 2>&1 && [ -z "${OPENCLAW_DIST:-}" ]; then
    warn "No openclaw on PATH and OPENCLAW_DIST is unset -- no gateway to check against; skipping the contract guard."
  elif node "$check"; then
    success "OpenClaw gateway wire contract verified"
  else
    fatal "OpenClaw gateway wire contract FAILED (see the named contract above). The dashboard's gateway client would silently misbehave against this openclaw version. Fix src/lib/openclaw/client.ts, or re-run with OPENCLAW_CONTRACT_CHECK=0 to deploy anyway. Dependencies, migrations, build and restart were NOT run."
  fi
}

# T-45 remote merge-receipt guard (runs BEFORE anything is installed or built).
# A promotion to `main` is only proof-of-record when its receipt -- supplied by
# the caller from what it read FROM THE REMOTE, never inferred locally -- is
# proved by those facts. The fleet reads that bundle and names it here; the
# release's OWN read-only verifier decides. A claimed check, target sha, named
# repair or consumer contract that the remote facts do not back is refused here,
# before npm ci / migrations / build / restart, instead of arriving as a silently
# unproven deploy. Exit codes: 0 proved, 1 findings, 2 usage/parse.
# $1 is scripts/merge-receipt-verify.ts of the release being deployed.
#
# CC_MERGE_RECEIPTS unset means this update claims no promotion: skipped LOUDLY,
# because "nothing was claimed" is not "nothing was wrong". Set
# CC_MERGE_RECEIPT_CHECK=0 to bypass for a receipt you have already read.
cc_merge_receipt_check() {
  local verify="$1" bundle="${CC_MERGE_RECEIPTS:-}" rc
  if [ "${CC_MERGE_RECEIPT_CHECK:-1}" = "0" ]; then
    warn "CC_MERGE_RECEIPT_CHECK=0 -- remote merge receipts NOT verified for this update."
  elif [ -z "$bundle" ]; then
    warn "CC_MERGE_RECEIPTS unset -- this update claims no promotion; remote merge receipts were NOT verified."
  elif [ ! -f "$bundle" ]; then
    fatal "CC_MERGE_RECEIPTS=$bundle does not exist -- a claim that cannot be read cannot be proved. Dependencies, migrations, build and restart were NOT run."
  elif [ ! -f "$verify" ]; then
    warn "scripts/merge-receipt-verify.ts not found in the release being deployed -- the supplied receipt bundle could NOT be verified."
  else
    # set -e is active for the updater; inspect the verifier's exit contract.
    set +e
    node --import tsx "$verify" "$bundle"
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
      success "Remote merge receipts verified for the target release"
    else
      fatal "Remote merge receipts FAILED (exit $rc: 1 findings / 2 usage-parse; see the named refusal above). The promotion is not proved by the remote facts, so this update is refused. Fix the receipt, or re-run with CC_MERGE_RECEIPT_CHECK=0 after reading it. Dependencies, migrations, build and restart were NOT run."
    fi
  fi
}

# LIVE-DERIVED pm2 app name (was hardcoded to "blackceo-command-center").
# On a box whose live CC runs under a different pm2 name (e.g. an operator box
# running "cc-prod" on :4000), the hardcoded name matched NOTHING: the atomic
# deploy then restarted/started a SECOND app under the assumed name, which
# fought the live one for the port. Resolution order — LIVE state wins over
# any assumed name:
#   1. CC_PM2_APP_NAME env — the same override scripts/deploy.sh and
#      scripts/atomic-deploy.sh already honor.
#   2. The pm2 app actually declaring this box's CC port (pm2 jlist, parsed by
#      scripts/lib/pm2-port-zombies.py --resolve-name; online apps win).
#   3. Fleet-canonical "blackceo-command-center" (ecosystem.config.cjs) — only
#      for boxes with no CC under pm2 at all (fresh install).
# $1 is pm2-port-zombies.py of the release being deployed. Prints the name.
cc_resolve_pm2_name() {
  local lib="$1" name=""
  if [ -n "${CC_PM2_APP_NAME:-}" ]; then
    name="$CC_PM2_APP_NAME"
    success "pm2 app name (CC_PM2_APP_NAME override): $name" >&2
  elif command -v pm2 >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1 && [ -f "$lib" ]; then
    name=$(pm2 jlist 9>&- 2>/dev/null \
      | python3 -s "$lib" --resolve-name "${CC_PORT:-4000}" "" 2>/dev/null \
      | head -1 || true)
    [ -n "$name" ] && success "pm2 app name (live, declares port ${CC_PORT:-4000}): $name" >&2
  fi
  if [ -z "$name" ]; then
    name="blackceo-command-center"
    warn "No live pm2 app declares port ${CC_PORT:-4000} — using fleet-canonical name: $name" >&2
  fi
  printf '%s\n' "$name"
}

# ----------------------------------------------------------
# Zero-downtime path
# ----------------------------------------------------------
# The live checkout, its node_modules and the served .next are NOT touched
# until the new release is built and promoted. The merge path below merges
# origin/main into the LIVE tree and runs `npm ci` there BEFORE building: from
# that moment the source no longer matches the running build, so any restart
# during the build (a crash, pm2, the watchdog) is refused by cc-start.sh's
# content guard (exit 78) and the Command Center stays dark until the build
# finishes -- 35 minutes on a client's Hostinger box (2026-09-28).
#
# Here: fetch only; stage the target commit's scripts/ OUTSIDE the live tree;
# check the gateway contract with the target's checker; then the target's
# scripts/atomic-deploy.sh --revision builds a candidate from that commit (its
# own npm ci and native gate, in its own directory), promotes it, fast-forwards
# the live tree onto it and restarts. Eligible when the update is a
# fast-forward of a clean tracked tree -- the fleet's normal case. Anything
# else (local commits, local edits, a divergent local main, the one-time
# runtime-config migration) takes the merge path below, unchanged.
# CC_UPDATE_ZERO_DOWNTIME=0 forces the merge path.
ZD_DONE=0
_zd_bash4() {
  local _c
  for _c in /opt/homebrew/bin/bash /usr/local/bin/bash bash; do
    if command -v "$_c" >/dev/null 2>&1 && \
       [ "$("$_c" -c 'echo "${BASH_VERSINFO[0]:-0}"' 2>/dev/null || echo 0)" -ge 4 ]; then
      printf '%s' "$_c"; return 0
    fi
  done
  return 1
}
if [ -d ".git" ] && [ "${CC_UPDATE_ZERO_DOWNTIME:-1}" = "1" ]; then
  step "Step 2: Fetch latest from GitHub (zero-downtime path check)"
  # Explicit refspec: a clone whose configured refspec names only a tag (seen on
  # client boxes) never moves origin/main on a bare `git fetch origin main`, so
  # the update would target a years-old origin/main.
  git fetch origin +refs/heads/main:refs/remotes/origin/main 2>&1 || fatal "git fetch failed"
  ZD_TARGET=$(git rev-parse origin/main)
  # CC_UPDATE_TARGET: a fleet roll pins one main commit for every box, so a merge
  # landing mid-roll never reaches the boxes that update after it. Every path
  # honours it: this one here, and the merge fallback below (which resolves the
  # same commit and refuses rather than converging to moving origin/main).
  if [ -n "${CC_UPDATE_TARGET:-}" ]; then
    git merge-base --is-ancestor "$CC_UPDATE_TARGET" "$ZD_TARGET" 2>/dev/null \
      || fatal "CC_UPDATE_TARGET $CC_UPDATE_TARGET is not a commit on origin/main"
    ZD_TARGET=$(git rev-parse "$CC_UPDATE_TARGET^{commit}")
  fi
  ZD_WHY=""
  git merge-base --is-ancestor HEAD "$ZD_TARGET" || ZD_WHY="the checkout has commits that are not on origin/main"
  [ -z "$ZD_WHY" ] && [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ] \
    && ZD_WHY="the checkout has uncommitted changes to tracked files"
  if [ -z "$ZD_WHY" ] && git show-ref --verify --quiet refs/heads/main \
     && ! git merge-base --is-ancestor refs/heads/main "$ZD_TARGET"; then
    ZD_WHY="local main has commits that are not on origin/main"
  fi
  ZD_BASH4=""
  [ -z "$ZD_WHY" ] && { ZD_BASH4="$(_zd_bash4)" || ZD_WHY="no bash 4+ for atomic-deploy.sh"; }
  [ -z "$ZD_WHY" ] && ! git cat-file -e "$ZD_TARGET:scripts/atomic-deploy.sh" 2>/dev/null \
    && ZD_WHY="the target release has no scripts/atomic-deploy.sh"
  if [ -n "$ZD_WHY" ]; then
    warn "Zero-downtime path not possible ($ZD_WHY) -- using the merge path (the live tree changes before the build)."
  else
    success "Zero-downtime path: target $ZD_TARGET is a fast-forward of the clean live checkout"
    ZD_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/cc-update-stage.XXXXXX")"
    # Staged scripts leave with the process; the live tree is never the stage.
    trap 'rc=$?; rm -rf "$ZD_STAGE"; { type _cc_exit_cleanup >/dev/null 2>&1 && _cc_exit_cleanup $rc; }' EXIT
    # Stage the target's scripts, plus the verifier's library ONLY when that
    # release ships it: `git archive` aborts on a pathspec the target does not
    # have, which refused the whole promotion on any older/leaner release.
    ZD_STAGE_PATHS=(scripts)
    git cat-file -e "$ZD_TARGET:src/lib/integration" 2>/dev/null \
      && ZD_STAGE_PATHS+=(src/lib/integration)
    git archive "$ZD_TARGET" "${ZD_STAGE_PATHS[@]}" | tar -x -C "$ZD_STAGE" \
      || fatal "Could not stage the target release's scripts. Nothing was changed."

    step "Step 3b: Verify the OpenClaw gateway wire contract (target release)"
    cc_contract_check "$ZD_STAGE/scripts/openclaw-contract-check.mjs"

    step "Step 3c: Verify remote merge receipts (target release)"
    cc_merge_receipt_check "$ZD_STAGE/scripts/merge-receipt-verify.ts"

    step "Step 6: Build + promote + restart (atomic deploy, zero-downtime)"
    CC_PM2_NAME="$(cc_resolve_pm2_name "$ZD_STAGE/scripts/lib/pm2-port-zombies.py")"
    ZD_ARGS=(--app-dir "$INSTALL_DIR" --pm2-app "$CC_PM2_NAME" --revision "$ZD_TARGET")
    [ -n "${CC_PORT:-}" ] && ZD_ARGS+=(--port "$CC_PORT")
    success "Atomic deploy source revision: $ZD_TARGET (the live tree stays on $(git rev-parse --short HEAD) until promotion)"
    set +e
    "$ZD_BASH4" "$ZD_STAGE/scripts/atomic-deploy.sh" "${ZD_ARGS[@]}" 9>&-
    ADEPLOY_RC=$?
    set -e
    case "$ADEPLOY_RC" in
      0) success "Atomic deploy GREEN — built beside the live release, promoted, and serving" ;;
      3) warn "Atomic deploy UNKNOWN (health indeterminate) — fresh build swapped but health not confirmed. NOT rolled back; investigate. See receipt above."; CC_HEALTH_UNKNOWN=1 ;;
      1) fatal "Atomic deploy FAILED and auto-rolled-back to the prior build — the update did NOT take effect on the running server. See the atomic-deploy receipt above." ;;
      2) fatal "Atomic deploy pre-flight failed (disk / build / deps) — old build untouched and still serving. Fix the reported issue and re-run this updater." ;;
      *) fatal "Atomic deploy exited with unexpected code $ADEPLOY_RC — refusing to declare the update successful." ;;
    esac
    # atomic-deploy fast-forwarded (or, from a detached HEAD, checked out) the
    # live tree onto the target. Attach it to main at the same commit: no file
    # changes, so the served build still matches the source.
    if [ "$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)" != "main" ]; then
      git branch -f main "$ZD_TARGET" 2>&1 && git checkout -q main 2>&1 \
        || fatal "Deployed $ZD_TARGET, but could not attach the checkout to main"
    fi
    [ "$(git rev-parse HEAD)" = "$ZD_TARGET" ] \
      || fatal "Post-deploy assertion failed: the live checkout is not on the deployed revision $ZD_TARGET"
    success "Checkout on main at the deployed revision"
    cc_sync_departments
    ZD_DONE=1
  fi
fi

if [ "$ZD_DONE" != "1" ]; then
# ---- merge path (steps 2-6): used only when the zero-downtime path is not possible ----
# ----------------------------------------------------------
# Pull latest
# ----------------------------------------------------------
step "Step 2: Pull latest from GitHub"

# BRAND-01/02: per-box runtime config must SURVIVE the update and must not be
# Git state. The four mutable files are now ignored; tracked *.example.json
# files are fresh-install templates. This updater is also the migration for
# boxes created before that architecture landed.
#
# Before syncing, snapshot every customized runtime file byte-for-byte. A file
# is customized when it is untracked, differs from the worktree's HEAD (staged
# or unstaged), OR was changed by a local commit since the local/upstream merge
# base. That third case is critical: comparing only with HEAD cannot see a
# locally committed brand, and the old reset discarded that commit and its data.
#
# Sync with `git merge origin/main`, never `git reset --hard`. A merge retains
# local commits. The one expected migration conflict is "locally modified
# runtime file vs upstream deletion"; resolve only those four paths to the
# upstream deletion, then restore the snapshotted data as ignored runtime state.
# Any other merge conflict aborts the update without deploying. Uncommitted
# non-runtime work is stashed temporarily and APPLIED BACK before deployment.
PER_BOX_CONFIG_FILES=(
  "config/company-config.json"
  "config/departments.json"
  "config/board-slas.json"
  "public/logo-config.json"
)
PER_BOX_TEMPLATE_FILES=(
  "config/company-config.example.json"
  "config/departments.example.json"
  "config/board-slas.example.json"
  "public/logo-config.example.json"
)
PRESERVE_DIR="$BACKUP_DIR/per-box-config-preserve"
PRESERVED=()
if [ -d ".git" ]; then
  # Explicit refspec: a clone whose configured refspec names only a tag (seen on
  # client boxes) never moves origin/main on a bare `git fetch origin main`, so
  # the update would target a years-old origin/main.
  git fetch origin +refs/heads/main:refs/remotes/origin/main 2>&1 || fatal "git fetch failed"
  # A pin governs THIS path too. The zero-downtime path honours CC_UPDATE_TARGET;
  # the fallback used to ignore it and merge moving origin/main, which deploys
  # an unapproved commit mid-roll. Resolve the approved commit here and merge
  # THAT; an unusable pin is fatal, never a silent fallback to main.
  SYNC_TARGET="origin/main"
  if [ -n "${CC_UPDATE_TARGET:-}" ]; then
    git cat-file -e "${CC_UPDATE_TARGET}^{commit}" 2>/dev/null \
      || fatal "REFUSED [CC_UPDATE_TARGET_UNKNOWN] CC_UPDATE_TARGET $CC_UPDATE_TARGET is not a commit in this checkout after fetch. Nothing was changed. Correct the pin or unset it."
    git merge-base --is-ancestor "$CC_UPDATE_TARGET" origin/main 2>/dev/null \
      || fatal "REFUSED [CC_UPDATE_TARGET_NOT_APPROVED] CC_UPDATE_TARGET $CC_UPDATE_TARGET is not a commit on origin/main. Nothing was changed. An approved target must be landed on the default branch before a roll pins it."
    SYNC_TARGET=$(git rev-parse "${CC_UPDATE_TARGET}^{commit}")
    success "Merge path pinned to approved target: $SYNC_TARGET"
  fi
  OLD_HEAD_SHA=$(git rev-parse HEAD 2>/dev/null || true)
  MERGE_BASE_SHA=$(git merge-base HEAD "$SYNC_TARGET" 2>/dev/null || true)

  for f in "${PER_BOX_CONFIG_FILES[@]}"; do
    customized=0
    if [ -f "$f" ]; then
      if ! git ls-files --error-unmatch "$f" >/dev/null 2>&1 || \
         ! git diff --quiet HEAD -- "$f" 2>/dev/null || \
         { [ -n "$MERGE_BASE_SHA" ] && ! git diff --quiet "$MERGE_BASE_SHA" HEAD -- "$f" 2>/dev/null; }; then
        customized=1
        mkdir -p "$PRESERVE_DIR/$(dirname "$f")"
        cp "$f" "$PRESERVE_DIR/$f" 2>/dev/null \
          || fatal "Could not snapshot per-box config $f — refusing to sync (its per-box data would be lost)"
        cmp -s "$f" "$PRESERVE_DIR/$f" \
          || fatal "Snapshot verification of $f failed — refusing to sync (its per-box data would be lost)"
        PRESERVED+=("$f")
        success "Per-box config snapshotted (customized on this box): $f"
      fi

      # Remove runtime edits from Git's merge surface after the verified
      # snapshot. Tracked paths return to HEAD; untracked paths move out of the
      # way until restoration. This prevents a worktree edit from blocking the
      # architecture-migration merge.
      if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then
        git checkout HEAD -- "$f" 2>/dev/null \
          || fatal "Could not prepare tracked runtime config $f for sync"
      elif [ "$customized" -eq 1 ]; then
        rm -f -- "$f"
      fi
    fi
  done

  STASH_SHA=""
  STASH_REF=""
  if [ -n "$(git status --porcelain --untracked-files=normal 2>/dev/null)" ]; then
    warn "Local uncommitted work detected — stashing temporarily before update"
    git stash push --include-untracked -m "auto-stash before update-$(date +%s)" 2>&1 \
      || fatal "Could not stash local work — refusing to sync"
    STASH_SHA=$(git rev-parse --verify refs/stash 2>/dev/null || true)
    [ -n "$STASH_SHA" ] || fatal "Local-work stash could not be verified — refusing to sync"
    STASH_REF="stash@{0}"
  fi

  set +e
  git -c user.name="BlackCEO Command Center Updater" \
      -c user.email="updater@localhost" merge --no-edit "$SYNC_TARGET" 2>&1
  MERGE_RC=$?
  set -e
  if [ "$MERGE_RC" -ne 0 ]; then
    MERGE_CONFLICTS=$(git diff --name-only --diff-filter=U 2>/dev/null || true)
    ONLY_RUNTIME_CONFLICTS=1
    [ -n "$MERGE_CONFLICTS" ] || ONLY_RUNTIME_CONFLICTS=0
    while IFS= read -r conflict; do
      [ -n "$conflict" ] || continue
      known=0
      for f in "${PER_BOX_CONFIG_FILES[@]}"; do
        [ "$conflict" = "$f" ] && known=1
      done
      [ "$known" -eq 1 ] || ONLY_RUNTIME_CONFLICTS=0
    done <<< "$MERGE_CONFLICTS"

    if [ "$ONLY_RUNTIME_CONFLICTS" -eq 1 ] && git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
      warn "Resolving expected one-time runtime-config migration conflicts"
      while IFS= read -r conflict; do
        [ -n "$conflict" ] && git rm -f -- "$conflict" >/dev/null
      done <<< "$MERGE_CONFLICTS"
      git -c user.name="BlackCEO Command Center Updater" \
          -c user.email="updater@localhost" commit --no-edit 2>&1 \
        || fatal "Could not record runtime-config migration merge"
    else
      git merge --abort >/dev/null 2>&1 || true
      if [ "${#PRESERVED[@]}" -gt 0 ]; then
        for f in "${PRESERVED[@]}"; do
          mkdir -p "$(dirname "$f")"
          cp "$PRESERVE_DIR/$f" "$f" 2>/dev/null || true
        done
      fi
      if [ -n "$STASH_SHA" ]; then
        git stash apply "$STASH_SHA" >/dev/null 2>&1 || true
      fi
      fatal "Upstream conflicts with locally committed code outside runtime config. Update aborted; local commits and stash were retained for manual merge."
    fi
  fi
  # Restore customized files. For an uncustomized pre-migration box, generate
  # the ignored runtime file from the newly tracked template instead.
  for i in "${!PER_BOX_CONFIG_FILES[@]}"; do
    f="${PER_BOX_CONFIG_FILES[$i]}"
    template="${PER_BOX_TEMPLATE_FILES[$i]}"
    was_preserved=0
    if [ "${#PRESERVED[@]}" -gt 0 ]; then
      for kept in "${PRESERVED[@]}"; do
        [ "$kept" = "$f" ] && was_preserved=1
      done
    fi
    if [ "$was_preserved" -eq 1 ]; then
      mkdir -p "$(dirname "$f")"
      cp "$PRESERVE_DIR/$f" "$f" 2>/dev/null \
        || fatal "RESTORE of per-box config $f FAILED — do NOT deploy; snapshot preserved at $PRESERVE_DIR/$f"
      cmp -s "$PRESERVE_DIR/$f" "$f" \
        || fatal "Restore verification of $f FAILED (content mismatch) — do NOT deploy; snapshot preserved at $PRESERVE_DIR/$f"
      success "Per-box config restored (survives update): $f"
      if [ -n "$OLD_HEAD_SHA" ] && ! git diff --quiet "$OLD_HEAD_SHA" "$SYNC_TARGET" -- "$f" 2>/dev/null; then
        warn "Upstream changed the prior tracked default for $f — this box's per-box client data was kept in ignored runtime state."
      fi
    elif [ ! -f "$f" ] && [ -f "$template" ]; then
      mkdir -p "$(dirname "$f")"
      cp "$template" "$f" 2>/dev/null \
        || fatal "Could not generate runtime config $f from $template"
      cmp -s "$template" "$f" \
        || fatal "Generated runtime config $f failed verification"
      success "Per-box runtime config generated from template: $f"
    fi
  done

  # Put ALL non-runtime uncommitted work back. Apply first, drop only after a
  # clean apply; on conflict the recovery stash remains reachable and deploy is
  # refused rather than silently losing or shipping half-applied work.
  if [ -n "$STASH_SHA" ]; then
    if git stash apply "$STASH_SHA" 2>&1; then
      git stash drop "$STASH_REF" >/dev/null 2>&1 || true
      success "Local uncommitted work restored after update"
    else
      fatal "Updated code conflicts with stashed local work. Deploy refused; recovery stash retained at $STASH_SHA."
    fi
  fi

  # Verify the architecture invariant after migration: runtime config must not
  # be tracked. A future regression here would recreate the branding-wipe class.
  for f in "${PER_BOX_CONFIG_FILES[@]}"; do
    template=""
    for i in "${!PER_BOX_CONFIG_FILES[@]}"; do
      [ "${PER_BOX_CONFIG_FILES[$i]}" = "$f" ] && template="${PER_BOX_TEMPLATE_FILES[$i]}"
    done
    if [ -n "$template" ] && [ -f "$template" ] && git ls-files --error-unmatch "$f" >/dev/null 2>&1; then
      fatal "Runtime config $f is still git-tracked after update — refusing to deploy"
    fi
  done

  if [ "${#PRESERVED[@]}" -gt 0 ]; then
    for f in "${PRESERVED[@]}"; do
      success "Verified machine-local runtime config is outside Git: $f"
    done
  fi

  # A merge while checked out on a feature branch leaves the box ON that
  # feature branch forever. Converge only after all machine-local files and any
  # stash have been restored, so even a rare branch-operation refusal leaves
  # the box's runtime state intact. Existing feature branches remain untouched.
  # If a divergent local main has unique commits, preserve its old tip under a
  # timestamped safety branch before repointing main; no commit is discarded.
  ACTIVE_BRANCH=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [ "$ACTIVE_BRANCH" != "main" ]; then
    if git show-ref --verify --quiet refs/heads/main \
       && ! git merge-base --is-ancestor refs/heads/main HEAD; then
      MAIN_SAFETY_BRANCH="pre-update-main-$(date +%Y%m%d-%H%M%S)"
      git branch "$MAIN_SAFETY_BRANCH" refs/heads/main 2>&1 \
        || fatal "Could not preserve divergent local main before branch convergence"
      warn "Divergent old local main preserved at $MAIN_SAFETY_BRANCH"
    fi
    git branch -f main HEAD 2>&1 \
      || fatal "Could not point local main at the safely merged update tip"
    git checkout main 2>&1 \
      || fatal "Latest code was merged, but checkout could not attach to main"
  fi
  [ "$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)" = "main" ] \
    || fatal "Post-sync branch assertion failed: checkout is not on main"
  git merge-base --is-ancestor "$SYNC_TARGET" HEAD \
    || fatal "Post-sync ancestry assertion failed: checkout does not contain the approved sync target $SYNC_TARGET"
  success "Checkout converged to main with $SYNC_TARGET; local commits retained"
else
  fatal "Install dir is not a git repo. Manual recovery required: clone $REPO_URL fresh."
fi

NEW_VERSION=""
[ -f version ] && NEW_VERSION=$(tr -d '[:space:]' < version)
success "New version: ${NEW_VERSION:-unknown}"

# ----------------------------------------------------------
# Departments sync + gateway wire-contract guard (see the shared-steps
# functions above; the guard runs BEFORE anything is installed or built).
# ----------------------------------------------------------
cc_sync_departments
step "Step 3b: Verify the OpenClaw gateway wire contract"
cc_contract_check "$INSTALL_DIR/scripts/openclaw-contract-check.mjs"

step "Step 3c: Verify remote merge receipts"
cc_merge_receipt_check "$INSTALL_DIR/scripts/merge-receipt-verify.ts"

# ----------------------------------------------------------
# Install dependencies
# ----------------------------------------------------------
step "Step 4: Install npm dependencies"
[ -f "package-lock.json" ] \
  || fatal "Reviewed package-lock.json is missing. Restore it from the release and retry; migrations, build and restart were not run."
# Never repair dependency resolution on a client box: npm install can silently
# replace the reviewed graph after a missing/out-of-sync lock or failed npm ci.
# ISSUE-09: PATH was prepended with the resolved Node 24 directory by
# _cc_require_supported_node above, so npm, npx and postinstall's
# `npm rebuild better-sqlite3` all compile against the runtime pm2 will exec.
# Previously this ran on whatever node the cron/update shell resolved, which is
# how the rebuilt native module came out with the wrong ABI.
#
# --ignore-scripts=false: npm ci WIPES node_modules first, and a user or global
# npmrc setting `ignore-scripts=true` (an operator hardening, measured on the
# canary Mac) then suppresses postinstall — so better-sqlite3's native build
# never runs and the box is left with no binding at all. The flag on the command
# line beats any npmrc, which is the only place this can be enforced from; the
# same flag is already on scripts/atomic-deploy.sh's npm ci for this reason.
#
# NODE_MODULES SURVIVAL: because npm ci wipes first, a failure here used to leave
# the box with NO node_modules. The live app kept serving only because the
# running process held the deleted files open; any restart would have
# crash-looped. So the previous tree is moved aside first and swapped back if
# anything between here and the native-module verdict fails.
# Paths are relative to the install directory, which is the working directory
# here and the one npm ci itself installs into.
_cc_nm_prev=""
_cc_restore_node_modules() {
  [ -n "$_cc_nm_prev" ] || return 0
  if [ -d "$_cc_nm_prev" ]; then
    echo "  ⚠ Restoring the previous node_modules so the running app survives a restart."
    rm -rf node_modules
    mv "$_cc_nm_prev" node_modules
  fi
  _cc_nm_prev=""
}
trap 'rc=$?; _cc_restore_node_modules; { type _cc_exit_cleanup >/dev/null 2>&1 && _cc_exit_cleanup $rc; }' EXIT
if [ -d node_modules ]; then
  rm -rf node_modules.prev
  if mv node_modules node_modules.prev; then
    _cc_nm_prev="node_modules.prev"
  else
    fatal "Could not move node_modules aside; refusing to run npm ci, which would wipe it. Migrations, build and restart were not run."
  fi
fi
npm ci --engine-strict --no-audit --no-fund --ignore-scripts=false 2>&1 \
  || fatal "npm ci failed. Fix the reported runtime, lockfile or registry error and retry. No npm install fallback is allowed; migrations, build and restart were not run."
success "Dependencies installed"

# ISSUE-09 follow-up: prove postinstall's rebuild actually produced a loadable
# binary. package.json runs `npm rebuild better-sqlite3` on postinstall, and
# that command REPORTS SUCCESS WITHOUT PRODUCING A BINARY. Measured on the
# operator Mac: it printed "rebuilt dependencies successfully" and exited 0
# while node_modules/better-sqlite3 held no .node file at all, so every later
# `new Database()` threw "Could not locate the bindings file". npm ci's exit
# code therefore says nothing about whether the app can open its database.
#
# Check the two things that matter, under the RESOLVED runtime rather than
# ambient node: the compiled binary exists, and it loads. Fail loud here, where
# the remedy is one command and nothing has been rebuilt or restarted yet,
# rather than letting the box crash-loop after the deploy.
_cc_assert_native_module_usable() {
  local mod="$1"
  local pkg="$INSTALL_DIR/node_modules/$mod"
  # node-gyp names the compiled artifact after binding.gyp's `target_name`, NOT
  # after the npm package name. better-sqlite3's target_name is
  # `better_sqlite3`, so the real file is build/Release/better_sqlite3.node.
  # The original "$mod.node" spelling therefore pointed at a path that has
  # never existed on ANY correctly installed box, and this guard fataled on
  # every single one of them — the updater aborted before migrations, build and
  # restart, fleet-wide, from ed3bcf55a (2026-09-17) until this fix. Map the
  # hyphens to underscores to name the real artifact.
  local lib="$pkg/build/Release/${mod//-/_}.node"
  # The defect class is narrow and worth stating: a package that IS installed
  # whose native binary is silently absent. A package that is not installed at
  # all is a different failure, and one npm ci already owns with a non-zero
  # exit that this script fatals on above. Firing here on an absent package
  # would also mean any environment with a stubbed npm could never run the
  # updater, which is a worse trade than the coverage it buys.
  if [ ! -d "$pkg" ]; then
    warn "$mod is not present under $INSTALL_DIR/node_modules -- skipping the native-module check (npm ci reported success, so nothing claims it should be there)."
    return 0
  fi
  # LOADING IT IS THE VERDICT. A derived path is a guess about someone else's
  # build config — the guess above is now right for better-sqlite3, but getting
  # it wrong is exactly what caused this outage, so it must not be able to
  # cause another. Ask the resolved node whether the module actually loads and
  # executes SQLite; a box that answers yes is a working box no matter where
  # its binary sits (a prebuild can land outside build/Release). $lib is only
  # consulted afterwards, to choose which remedy the operator is handed.
  if "$CC_NODE_BIN" -e "
    const { createRequire } = require('module');
    const req = createRequire(process.argv[1] + '/node_modules/');
    let M = req(process.argv[2]);
    if (M && typeof M !== 'function') M = M.default || M;
    const db = new M(':memory:');
    try { if (db.prepare('SELECT 42 AS a').get().a !== 42) process.exit(3); } finally { db.close(); }
  " "$INSTALL_DIR" "$mod" >/dev/null 2>&1; then
    success "Native module $mod verified: loads and executes SQLite under $CC_NODE_BIN"
    return 0
  fi
  if [ ! -f "$lib" ]; then
    fatal "npm ci completed but $mod has no compiled binary at $lib and does not load. postinstall's 'npm rebuild $mod' exits 0 even when it compiles nothing, so its success is not evidence. Run 'cd $INSTALL_DIR/node_modules/$mod && npx node-gyp rebuild' and re-run the updater; migrations, build and restart were not run."
  fi
  fatal "$mod is present at $lib but cannot be loaded and used by $CC_NODE_BIN ($("$CC_NODE_BIN" --version 2>/dev/null || echo unknown), module ABI $("$CC_NODE_BIN" -p process.versions.modules 2>/dev/null || echo unknown)). This is the native ABI mismatch that crash-loops the Command Center. Run 'cd $INSTALL_DIR/node_modules/$mod && npx node-gyp rebuild' with that same node and re-run the updater; migrations, build and restart were not run."
}
_cc_assert_native_module_usable better-sqlite3

# The new tree is proven loadable. Drop the safety copy and disarm the restore;
# everything after this point fails forward onto a working node_modules.
rm -rf "$_cc_nm_prev"
_cc_nm_prev=""
trap 'rc=$?; { type _cc_exit_cleanup >/dev/null 2>&1 && _cc_exit_cleanup $rc; }' EXIT

# ----------------------------------------------------------
# Run any database migrations (if seed files changed)
# ----------------------------------------------------------
step "Step 5: Database migrations (if applicable)"
# Schema/data migrations are applied automatically and idempotently by the
# TypeScript migration runner (src/lib/db/migrate.ts -> runMigrations) on start;
# there is nothing to apply here. The legacy seed-departments*.sql files are
# demo-only artifacts and now live (non-executed) under docs/archive/legacy-demo-sql/.
if [ -f "seed-departments-fixed.sql" ] || [ -f "seed-departments.sql" ]; then
  warn "Legacy demo seed SQL found at repo root — this is DEMO-ONLY data."
  warn "  Files: $(ls seed-departments*.sql 2>/dev/null | tr '\n' ' ')"
  warn "  Do NOT run these on a client/production box: they inject fake demo tasks."
  warn "  Real migrations run automatically via the app's migration runner."
  warn "  These files belong in docs/archive/legacy-demo-sql/ — move them there."
fi

# ----------------------------------------------------------
# Build + restart (atomic deploy)
# ----------------------------------------------------------
# BUILD-05: the old updater pulled new code + `npm ci`, then did a bare
# `pm2 reload` — it NEVER recompiled. pm2 reload restarts the process onto the
# SAME stale `.next` build, so freshly-merged pages/components never took effect
# (the dead client Kanban class). The recompile MUST happen between install and
# restart. We route through scripts/atomic-deploy.sh, which builds into a temp
# dir, gates on a FRESH .next/BUILD_ID (mtime > build start), atomically swaps
# .next (no missing-build window), restarts pm2 onto the fresh build, and
# health-checks with auto-rollback. We deliberately do NOT use a bare
# `npm run build` here (that path — used by the deprecated scripts/deploy.sh —
# does a non-atomic `rm -rf .next` before building, opening a window where the
# server has no build to serve).
step "Step 6: Build + restart (atomic deploy)"
# LIVE-DERIVED pm2 app name (was hardcoded to "blackceo-command-center").
# On a box whose live CC runs under a different pm2 name (e.g. an operator box
# running "cc-prod" on :4000), the hardcoded name matched NOTHING: the atomic
# deploy then restarted/started a SECOND app under the assumed name, which
# fought the live one for the port. Resolution order — LIVE state wins over
# any assumed name:
#   1. CC_PM2_APP_NAME env — the same override scripts/deploy.sh and
#      scripts/atomic-deploy.sh already honor.
#   2. The pm2 app actually declaring this box's CC port (pm2 jlist, parsed by
#      scripts/lib/pm2-port-zombies.py --resolve-name; online apps win).
#   3. Fleet-canonical "blackceo-command-center" (ecosystem.config.cjs) — only
#      for boxes with no CC under pm2 at all (fresh install).
# CC_PORT is an override on the same footing as CC_APP_DIR / CC_PM2_APP_NAME:
# when set it is used verbatim (for the pm2-port lookup below and passed
# through to atomic-deploy) instead of the built-in 4000 default. Echo it so
# the receipt shows which port this run actually targeted.
if [ -n "${CC_PORT:-}" ]; then
  success "CC port (CC_PORT override): $CC_PORT"
fi
CC_PM2_NAME="$(cc_resolve_pm2_name "$INSTALL_DIR/scripts/lib/pm2-port-zombies.py")"
ATOMIC_DEPLOY="$INSTALL_DIR/scripts/atomic-deploy.sh"

# atomic-deploy.sh requires bash 4+ (macOS system bash is 3.2). Resolve one.
BASH4=""
for _cand in /opt/homebrew/bin/bash /usr/local/bin/bash bash; do
  if command -v "$_cand" >/dev/null 2>&1 && \
     [ "$("$_cand" -c 'echo "${BASH_VERSINFO[0]:-0}"' 2>/dev/null || echo 0)" -ge 4 ]; then
    BASH4="$_cand"; break
  fi
done

DEPLOY_OK=0
if [ -f "$ATOMIC_DEPLOY" ] && [ -n "$BASH4" ]; then
  ADEPLOY_ARGS=(--app-dir "$INSTALL_DIR" --pm2-app "$CC_PM2_NAME")
  DEPLOY_REVISION="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null)" \
    || fatal "Could not resolve the merged commit SHA for atomic deployment."
  ADEPLOY_ARGS+=(--revision "$DEPLOY_REVISION")
  success "Atomic deploy source revision: $DEPLOY_REVISION"
  [ -n "${CC_PORT:-}" ] && ADEPLOY_ARGS+=(--port "$CC_PORT")
  # set -e is active for the updater; suspend it around the deploy so we can
  # inspect its exit-contract code (0 green / 1 rolled-back / 2 pre-flight / 3 unknown).
  set +e
  "$BASH4" "$ATOMIC_DEPLOY" "${ADEPLOY_ARGS[@]}" 9>&-
  ADEPLOY_RC=$?
  set -e
  case "$ADEPLOY_RC" in
    0) success "Atomic deploy GREEN — fresh build compiled, atomically swapped, and serving"; DEPLOY_OK=1 ;;
    3) warn "Atomic deploy UNKNOWN (health indeterminate) — fresh build swapped but health not confirmed. NOT rolled back; investigate. See receipt above."; DEPLOY_OK=1; CC_HEALTH_UNKNOWN=1 ;;
    1) fatal "Atomic deploy FAILED and auto-rolled-back to the prior build — the update did NOT take effect on the running server. See the atomic-deploy receipt above." ;;
    2) fatal "Atomic deploy pre-flight failed (disk / build / deps) — old build untouched, code NOT recompiled. Fix the reported issue and re-run this updater." ;;
    *) fatal "Atomic deploy exited with unexpected code $ADEPLOY_RC — refusing to declare the update successful." ;;
  esac
fi

if [ "$DEPLOY_OK" -ne 1 ]; then
  # DEGRADED FALLBACK: atomic-deploy.sh or bash 4+ is not available on this box
  # (older checkout / no Homebrew bash). We MUST still recompile — a plain
  # `pm2 reload` would serve the OLD build (the BUILD-05 bug). Do an IN-PLACE
  # `next build` (which writes into .next WITHOUT the destructive `rm -rf .next`
  # window scripts/deploy.sh used), verify a BUILD_ID landed, then reload pm2.
  #
  # PRES-046: even this degraded path must keep the content contract. The build
  # input inventory is captured BEFORE compilation and re-captured AFTER; any
  # change in between FAILS the update (frozen-source rule — the served bytes
  # could not be vouched for). A passing build then gets the SAME immutable
  # build-inventory.json manifest atomic-deploy.sh writes, so cc-start.sh and
  # /api/health/deep can verify the artifact no matter which path built it.
  warn "atomic-deploy.sh or bash 4+ not available — falling back to in-place build + reload (DEGRADED path)."
  UPD_INV_LIB="$INSTALL_DIR/scripts/lib/build-inventory.sh"
  UPD_BUILD_START=$(date +%s)
  UPD_PRE_INV=""
  if [ -f "$UPD_INV_LIB" ]; then
    UPD_PRE_INV=$(bash "$UPD_INV_LIB" --digest "$INSTALL_DIR" 2>/dev/null || true)
  fi
  set +e
  npm run build 2>&1 | tail -8
  BUILD_RC=${PIPESTATUS[0]}
  set -e
  [ "${BUILD_RC:-1}" -eq 0 ] || fatal "Build failed (exit ${BUILD_RC}) — refusing to reload onto a stale/broken build."
  [ -f "$INSTALL_DIR/.next/BUILD_ID" ] || fatal "Build produced no .next/BUILD_ID — refusing to reload onto an incomplete build."
  if [ -f "$UPD_INV_LIB" ] && [ -n "$UPD_PRE_INV" ]; then
    UPD_POST_INV=$(bash "$UPD_INV_LIB" --digest "$INSTALL_DIR" 2>/dev/null || true)
    if [ -z "$UPD_POST_INV" ]; then
      fatal "PRES-046: post-build content inventory computation failed — refusing to reload an unverifiable build."
    fi
    if [ "$UPD_POST_INV" != "$UPD_PRE_INV" ]; then
      fatal "PRES-046 FROZEN-SOURCE VIOLATION: compile-affecting inputs changed DURING the degraded-path build (pre=$UPD_PRE_INV post=$UPD_POST_INV). The candidate is discarded — fix the concurrent modification and re-run."
    fi
    UPD_BUILD_ID=$(tr -d '[:space:]' < "$INSTALL_DIR/.next/BUILD_ID" 2>/dev/null || echo unknown)
    if ! bash "$UPD_INV_LIB" --manifest "$INSTALL_DIR" "$INSTALL_DIR/.next" "$UPD_BUILD_ID" "$UPD_BUILD_START" >/dev/null 2>&1; then
      fatal "PRES-046: failed to write build-inventory.json manifest — refusing to reload an unverifiable build."
    fi
    success "Frozen-source proof passed on degraded path (inventory $UPD_POST_INV); manifest written"
  else
    fatal "PRES-046: scripts/lib/build-inventory.sh unavailable — the degraded build path cannot produce a verifiable artifact. Update the checkout (scripts/lib must exist) and re-run."
  fi
  success "Rebuild complete (.next/BUILD_ID present)"

  if command -v pm2 >/dev/null 2>&1; then
    # Target the LIVE app name first — reloading ecosystem.config.cjs on a box
    # whose CC runs under a non-fleet name would START a second app that fights
    # the live one for the port (same defect class as the old hardcoded name).
    if pm2 list 9>&- 2>/dev/null | grep -q "$CC_PM2_NAME"; then
      pm2 reload "$CC_PM2_NAME" 9>&- 2>&1 || pm2 restart "$CC_PM2_NAME" 9>&- 2>&1 || warn "PM2 reload failed — restart manually with: pm2 restart $CC_PM2_NAME"
      success "PM2 reloaded '$CC_PM2_NAME' onto fresh build"
    elif pm2 list 9>&- 2>/dev/null | grep -q "command-center\|blackceo"; then
      pm2 reload ecosystem.config.cjs 9>&- 2>&1 || pm2 restart all 9>&- 2>&1 || warn "PM2 reload failed — restart manually with pm2 restart all"
      success "PM2 reloaded onto fresh build"
    else
      warn "PM2 installed but no command-center process found — start manually with: pm2 start ecosystem.config.cjs"
    fi
  else
    warn "PM2 not installed — restart the Next.js prod server manually."
  fi
fi

fi
# ---- end merge path ----

NEW_VERSION=""
[ -f version ] && NEW_VERSION=$(tr -d '[:space:]' < version)

# ----------------------------------------------------------
# Operator kill-flag receipt (F6)
# ----------------------------------------------------------
# A deploy must never be the reason an operator's emergency stop quietly
# changed state. Report — after the swap — what the app will actually resolve
# on its next boot, and from where. This is a REPORT, never a mutation: the
# updater does not set, clear, or migrate a flag.
step "Step 7: Operator kill-flag receipt"
CC_OVERRIDES_FILE="${CC_OPERATOR_OVERRIDES_FILE:-}"
if [ -z "$CC_OVERRIDES_FILE" ]; then
  for _cand in "$HOME/.blackceo/command-center/operator-overrides.env" \
               "/data/.blackceo/command-center/operator-overrides.env"; do
    [ -f "$_cand" ] && { CC_OVERRIDES_FILE="$_cand"; break; }
  done
fi
KILLFLAG_DURABLE=""
[ -n "$CC_OVERRIDES_FILE" ] && [ -f "$CC_OVERRIDES_FILE" ] && \
  KILLFLAG_DURABLE=$(grep -E '^[[:space:]]*(export[[:space:]]+)?DISABLE_STALE_TASK_SWEEP[[:space:]]*=' "$CC_OVERRIDES_FILE" 2>/dev/null | tail -1 || true)
KILLFLAG_ENVFILE=""
for _envf in "$INSTALL_DIR/.env.production.local" "$INSTALL_DIR/.env.local"; do
  [ -f "$_envf" ] && KILLFLAG_ENVFILE=$(grep -E '^[[:space:]]*(export[[:space:]]+)?DISABLE_STALE_TASK_SWEEP[[:space:]]*=' "$_envf" 2>/dev/null | tail -1 || true)
  [ -n "$KILLFLAG_ENVFILE" ] && break
done

if [ -n "$KILLFLAG_DURABLE" ] || [ -n "$KILLFLAG_ENVFILE" ]; then
  warn "STALE-TASK SWEEP KILL-FLAG IS SET on this box — stale/blocked tasks are NOT being escalated."
  [ -n "$KILLFLAG_DURABLE" ] && warn "  durable override: $CC_OVERRIDES_FILE  ($KILLFLAG_DURABLE)"
  [ -n "$KILLFLAG_ENVFILE" ] && warn "  app env file (NOT deploy-proof — a re-clone or 'git clean -fdx' erases it): $KILLFLAG_ENVFILE"
  if [ -n "$KILLFLAG_ENVFILE" ] && [ -z "$KILLFLAG_DURABLE" ]; then
    warn "  This stop lives ONLY in the checkout. Make it survive the next deploy:"
    warn "    bash $INSTALL_DIR/scripts/operator-flag.sh set DISABLE_STALE_TASK_SWEEP 1"
  fi
  warn "  This is an emergency stop, not a resting state. Undo with:"
  warn "    bash $INSTALL_DIR/scripts/operator-flag.sh unset DISABLE_STALE_TASK_SWEEP"
else
  success "No operator kill-flag set — stale-task sweep will run (escalation active)."
fi

# ----------------------------------------------------------
# Write UPDATE PENDING flag for agent
# ----------------------------------------------------------
step "Step 8: Notify agent via AGENTS.md flag"
if [ -d "/data/clawd" ]; then
  WORKSPACE="/data/clawd"
else
  WORKSPACE="$HOME/clawd"
fi
AGENTS_FILE="$WORKSPACE/AGENTS.md"
mkdir -p "$WORKSPACE"
touch "$AGENTS_FILE"

# Remove old command-center flag SECTION if present.
# U53 (HL/U68) fix: this used to be a bare `grep -v` on the header line ONLY
# ("## 🔴 COMMAND CENTER UPDATE PENDING"), which stripped the header but left
# the numbered-steps body (the "was updated from X to Y" line through the
# "Backup of pre-update state:" line) orphaned in AGENTS.md on every repeat
# run — those stale bodies accumulate forever and mislead the box agent. This
# now removes the ENTIRE section (header through the trailing "Backup of
# pre-update state:" line) as one block. It also self-heals any header-less
# orphan bodies a previous run already left behind, by recognizing the same
# body's unique opening line even without its header still present.
awk '
  BEGIN { skip = 0 }
  /^##.*COMMAND CENTER UPDATE PENDING/ { skip = 1; next }
  skip == 0 && /^BlackCEO Command Center was updated from / { skip = 1; next }
  skip == 1 {
    if ($0 ~ /^Backup of pre-update state:/) { skip = 0 }
    next
  }
  { print }
' "$AGENTS_FILE" > "$AGENTS_FILE.tmp" 2>/dev/null || true
mv "$AGENTS_FILE.tmp" "$AGENTS_FILE" 2>/dev/null || true

if [ "$CC_AUTO_UPDATE" -eq 1 ]; then
  OWNER_STEP='3. Do NOT message the owner about this update (the scheduled auto-update already told them; they get only the 2:15 notice and the cancel reply).'
else
  OWNER_STEP="3. Tell the owner: \"Command Center updated to ${NEW_VERSION}. [list any items that need owner action]\""
fi

cat >> "$AGENTS_FILE" <<EOF

## 🔴 COMMAND CENTER UPDATE PENDING

BlackCEO Command Center was updated from ${OLD_VERSION:-unknown} to ${NEW_VERSION:-unknown} on $(date -u +%Y-%m-%dT%H:%M:%SZ).

Read \`$INSTALL_DIR/CHANGELOG.md\` (top entry) and:
1. Verify the app is running (curl http://localhost:4000/api/health or check pm2 status)
2. Run any SQL migrations if the changelog mentions schema changes
${OWNER_STEP}
4. Remove this section from AGENTS.md when complete

Backup of pre-update state: $BACKUP_DIR
EOF
success "AGENTS.md flag written"

# ----------------------------------------------------------
# Record version + check timestamp
# ----------------------------------------------------------
date -u +%Y-%m-%dT%H:%M:%SZ > "$INSTALL_DIR/.last-update-check" 2>/dev/null || true

# G2 ensure-reasoning (update END): restore reasoning + five levels + real
# contextWindow on every model entry; fail the update if gaps remain.
# DATABASE_PATH: hand the child the served DB cc_resolve_live_db already
# names, so --from-registry reads the registry instead of tripping the C8
# guard (the script also degrades non-fatally without it — QC defect 1).
if [ -f "$INSTALL_DIR/scripts/ensure-reasoning.ts" ]; then
  echo "  Ensuring reasoning levels on every model (g-cc-reasoning)..."
  ENSURE_DB="$(cc_resolve_live_db)"
  if ! (cd "$INSTALL_DIR" && [ -n "$ENSURE_DB" ] && export DATABASE_PATH="$ENSURE_DB"; npx tsx scripts/ensure-reasoning.ts --from-registry); then
    echo "  ✗ ensure-reasoning: model entries still missing reasoning fields — reporting FAILED"
    _cc_write_result FAILED "ensure-reasoning gaps remain after update (see log)"
    exit 1
  fi
fi

step "Update complete"
echo ""
echo "  ✓ Command Center updated from ${OLD_VERSION:-unknown} to ${NEW_VERSION:-unknown}"
echo "  ✓ Backup: $BACKUP_DIR"
echo "  ✓ Log: $LOG_FILE"
echo "  ✓ Agent flag written to: $AGENTS_FILE"
echo ""
echo "  Next steps:"
echo "    1. Verify the app is responsive (curl /api/health if endpoint exists)"
echo "    2. Tell your agent: 'Process the COMMAND CENTER UPDATE PENDING section in my AGENTS.md'"
echo ""
if [ "$CC_HEALTH_UNKNOWN" -eq 1 ]; then
  # Health was never confirmed: this is NOT an update the caller may count as done.
  _cc_write_result FAILED "atomic deploy health unknown (exit 3): new build swapped in, health not confirmed, not rolled back"
  echo "  ✗ Health not confirmed after deploy — reporting FAILED so the caller repairs or rolls back."
  exit 1
fi
if [ "${CC_RESULT_COMMIT_BEFORE:-}" = "$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || true)" ] \
   && [ "${CC_RESULT_BEFORE:-}" = "${NEW_VERSION:-}" ]; then
  _cc_write_result CURRENT "already on the latest release"
else
  _cc_write_result UPDATED "updated"
fi
