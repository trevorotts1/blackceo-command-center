#!/usr/bin/env bash
# ============================================================================
# no-auto-db-backup.test.sh
#
# Trevor's order (2026-12-21): the Command Center must NEVER make a copy of the
# client database on its own (clients ran out of disk). A copy is made only when
# a person explicitly asks: `atomic-deploy.sh --db-backup` or CC_DB_BACKUP=1.
#
#   T1  default deploy (no flag, no env)  -> NO copy, deploy not refused
#   T2  opt-in via --db-backup            -> exactly ONE copy, verified
#   T3  opt-in via CC_DB_BACKUP=1         -> exactly ONE copy
#   T4  nothing in the repo sets the opt-in (no script passes --db-backup or
#       exports CC_DB_BACKUP=1; only docs/tests mention it)
#   T5  no script runs a database copy on a schedule (cron/launchd/pm2 files)
#
# Drives the REAL phase 1b code, extracted from scripts/atomic-deploy.sh.
# Local fixtures only; no pm2, no build, no network.
# Run:  bash tests/unit/no-auto-db-backup.test.sh
# ============================================================================
set -u
source "$(dirname "${BASH_SOURCE[0]}")/../setup/no-real-launchctl.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ATOMIC="$REPO/scripts/atomic-deploy.sh"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  PASS  %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL  %s\n' "$1"; [ $# -ge 2 ] && printf '        %s\n' "$2"; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cc-no-auto-db-backup.XXXXXX")" || exit 1
trap 'rm -rf "$WORK"' EXIT

# Extract: python probe helpers + phase 1b (up to the 1b'' marker).
awk '/^_CC_PY_PROBE_TOKEN=/{f=1} /^# ── 1b\x27\x27\./{f=0} f' "$ATOMIC" > "$WORK/phase1b.sh"
[ -s "$WORK/phase1b.sh" ] && ok "extracted phase 1b from atomic-deploy.sh" || { bad "extract phase 1b"; exit 1; }

python3 - "$WORK/live.db" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1]); c.execute("create table t(x)"); c.executemany("insert into t values(?)", [(i,) for i in range(50)]); c.commit(); c.close()
PY

# run_1b <opt_in:0|1> -> prints rc; copies land beside live.db
run_1b() {
  rm -f "$WORK"/live.db.backup.autodeploy.* 2>/dev/null
  ( set -u
    _log(){ :; }; _warn(){ :; }; _ok(){ :; }; _err(){ :; }
    _preflight_abort_receipt(){ echo "ABORT: $*" >&2; }
    _configured_db_path(){ return 1; }
    . "$REPO/scripts/lib/backup-retention.sh"
    DB_PATH_OVERRIDE="$WORK/live.db"; APP_DIR="$WORK"; DB_BACKUP_OPT_IN="$1"
    . "$WORK/phase1b.sh"
    echo "REACHED_END DB_BACKUP=${DB_BACKUP:-}"
  ) 2>"$WORK/err.txt" >"$WORK/out.txt"
  echo $?
}
count() { ls "$WORK"/live.db.backup.autodeploy.* 2>/dev/null | wc -l | tr -d ' '; }

printf '\n== T1 default: no copy\n'
rc="$(run_1b 0)"
[ "$rc" = "0" ] && grep -q 'REACHED_END DB_BACKUP=$' "$WORK/out.txt" && ok "default deploy continues past 1b, DB_BACKUP empty (not refused)" || bad "default 1b" "rc=$rc $(cat "$WORK/out.txt" "$WORK/err.txt")"
[ "$(count)" = "0" ] && ok "default deploy created NO database copy" || bad "default deploy created a copy" "$(ls "$WORK")"

printf '\n== T2 opt-in: one copy\n'
rc="$(run_1b 1)"
[ "$rc" = "0" ] && ok "opt-in 1b completes" || bad "opt-in 1b" "rc=$rc $(cat "$WORK/err.txt")"
[ "$(count)" = "1" ] && ok "opt-in created exactly one copy" || bad "opt-in copy count" "$(count)"

printf '\n== T3 flag and env both wire to the opt-in\n'
grep -q -- '--db-backup)  *DB_BACKUP_OPT_IN=1' "$ATOMIC" && ok "--db-backup flag sets the opt-in" || bad "--db-backup flag wiring"
grep -q '\[\[ "\${CC_DB_BACKUP:-}" == "1" \]\] && DB_BACKUP_OPT_IN=1' "$ATOMIC" && ok "CC_DB_BACKUP=1 sets the opt-in" || bad "CC_DB_BACKUP wiring"
grep -q '^DB_BACKUP_OPT_IN=0' "$ATOMIC" && ok "opt-in defaults to 0" || bad "opt-in default"

printf '\n== T4 nothing in the repo sets the opt-in\n'
# Shipped code = everything except docs, tests and this repo's markdown/changelog.
hits="$(cd "$REPO" && grep -rIn -E -e '--db-backup|CC_DB_BACKUP' . \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=evidence --exclude-dir=QUALITY-CONTROL --exclude-dir=docs --exclude-dir=tests \
  --exclude='*.md' --exclude=package-lock.json --exclude=qc-cc.sh \
  | grep -v '^./scripts/atomic-deploy.sh:' || true)"
[ -z "$hits" ] && ok "no script/config outside atomic-deploy.sh mentions the opt-in" || bad "something references the opt-in" "$hits"
# Inside atomic-deploy.sh the only legal mentions: option parsing, comments, log text, the default line.
inner="$(grep -n -E 'DB_BACKUP_OPT_IN=1|export CC_DB_BACKUP|CC_DB_BACKUP=1' "$ATOMIC" | grep -v -E '^[0-9]+:\s*#' | grep -v -E -- '--db-backup\)|CC_DB_BACKUP:-|_log ' || true)"
[ -z "$inner" ] && ok "atomic-deploy.sh never sets the opt-in itself" || bad "atomic-deploy.sh sets the opt-in" "$inner"
# Callers that invoke atomic-deploy.sh must not pass the flag.
callers="$(cd "$REPO" && grep -rIn 'atomic-deploy.sh' update.sh scripts .github --exclude-dir=node_modules --exclude=qc-cc.sh 2>/dev/null | grep -E -e '--db-backup|CC_DB_BACKUP' | grep -v 'no-auto-db-backup.test.sh' || true)"
[ -z "$callers" ] && ok "no caller passes the opt-in to atomic-deploy.sh" || bad "caller passes opt-in" "$callers"

printf '\n== T5 no scheduled database copy\n'
sched="$(cd "$REPO" && grep -rIln -E 'presentation-db-hygiene|fix35-presentation-board-hygiene|db:backup|\.backup\(' \
  ecosystem*.cjs scripts/install scripts/*.sh update.sh check-updates.sh .github/workflows 2>/dev/null || true)"
sched="$(printf '%s\n' "$sched" | grep -v -E '^$|l21-remote-db-guards|no-auto-db-backup|atomic-deploy.sh|qc-cc.sh' || true)"
[ -z "$sched" ] && ok "no cron/launchd/pm2/installer/update path runs a database copy" || bad "scheduled copy path" "$sched"

printf '\n== SUMMARY\n  PASS %d\n  FAIL %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
