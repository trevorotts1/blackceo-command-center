#!/usr/bin/env bash
# A failed-rollback receipt (ROLLBACK_VERIFY_FAILED etc.) must not block every
# later deploy: if the live prior release is healthy the next deploy finishes the
# rollback bookkeeping itself, removes only the deploy-made candidate dirs and
# never touches app data. A still-unhealthy box must still be refused.
# Runs the REAL reconcile function extracted from scripts/atomic-deploy.sh.
# SCRIPT=<path> runs the same cases against another copy (mutation proof).
set -u
source "$(dirname "${BASH_SOURCE[0]}")/../setup/no-real-launchctl.sh"
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
F="${SCRIPT:-scripts/atomic-deploy.sh}"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  ok   - %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL - %s\n' "$1"; }

fn() { awk -v n="$1" '$0 ~ "^"n"\\(\\) \\{"{p=1} p{print} p&&/^}$/{exit}' "$F"; }
FUNCS="$(fn _ccbi_transaction_field; fn _ccbi_finish_verified_rollback; fn _ccbi_reconcile_abandoned_transaction)"
[[ -n "$FUNCS" ]] && ok "reconcile function extracted" || bad "could not extract the reconcile function"

FUNCFILE="$(mktemp)"; printf '%s\n' "$FUNCS" > "$FUNCFILE"
run_case() { # phase health_exit [release_dir candidate_next, "@" = the app dir] -> sets APP, rc
  APP="$(mktemp -d)"
  local rel="${3:-@/.release-candidate.1}" nxt="${4:-@/.next.candidate.1}"; rel="${rel//@/$APP}"; nxt="${nxt//@/$APP}"
  mkdir -p "$APP/.release-candidate.1" "$APP/.next.candidate.1" "$APP/.node_modules.candidate.1" "$APP/data" "$APP/.next"
  echo keep > "$APP/data/client.db"; echo live > "$APP/.next/BUILD_ID"
  printf '{"phase":"%s","revision":"abc","release_dir":"%s","candidate_next_park":"%s","candidate_deps_park":"%s","build_id":"cand"}' \
    "$1" "$rel" "$nxt" "$APP/.node_modules.candidate.1" > "$APP/.atomic-deploy-transaction.json"
  rc=$(HC_EXIT="$2" APP_DIR="$APP" CC_NODE_BIN=node FUNCFILE="$FUNCFILE" bash -c '
    _warn(){ :; }; _err(){ :; }; _ok(){ :; }
    TRANSACTION_RECEIPT="$APP_DIR/.atomic-deploy-transaction.json"
    _ccbi_archive_transaction_receipt(){ mv "$TRANSACTION_RECEIPT" "$APP_DIR/.atomic-deploy-transaction.reconciled.x"; }
    _ccbi_reconcile_move(){ return 0; }
    _run_health_check(){ printf -v "$1" "%s" "{}"; return "$HC_EXIT"; }
    source "$FUNCFILE"
    _ccbi_reconcile_abandoned_transaction; echo $?' 2>/dev/null | tail -1)
}

for ph in ROLLBACK_VERIFY_FAILED ROLLBACK_SERVICE ROLLBACK_HEALTH; do
  run_case "$ph" 0
  [[ "$rc" == 0 ]] && ok "$ph + healthy live release: reconciled (rc 0)" || bad "$ph + healthy: rc=$rc (blocked)"
  [[ ! -d "$APP/.release-candidate.1" && ! -d "$APP/.next.candidate.1" && ! -d "$APP/.node_modules.candidate.1" ]] && ok "$ph: candidate leftovers removed" || bad "$ph: leftovers still present"
  [[ -f "$APP/data/client.db" && -f "$APP/.atomic-deploy-transaction.reconciled.x" && ! -f "$APP/.atomic-deploy-transaction.json" ]] && ok "$ph: client data kept, receipt archived" || bad "$ph: data/receipt state wrong"
done

run_case ROLLBACK_VERIFY_FAILED 1
[[ "$rc" == 1 ]] && ok "control: unhealthy live release is still refused" || bad "control: unhealthy rc=$rc"
[[ -f "$APP/.atomic-deploy-transaction.json" && -d "$APP/.release-candidate.1" ]] && ok "control: refusal keeps receipt and candidate" || bad "control: refusal mutated state"

run_case ROLLED_BACK_VERIFIED 1
[[ "$rc" == 0 && ! -d "$APP/.release-candidate.1" ]] && ok "control: ROLLED_BACK_VERIFIED behaves as before" || bad "control: ROLLED_BACK_VERIFIED rc=$rc"

# A hand-edited receipt naming client data (directly or through ..) must never be deleted.
run_case ROLLBACK_VERIFY_FAILED 0 "@/data" "@/.next.candidate.1/../data"
[[ "$rc" == 0 && -f "$APP/data/client.db" ]] && ok "receipt pointing at app data: data kept" || bad "receipt pointing at app data: rc=$rc, data present=$([[ -f $APP/data/client.db ]] && echo y || echo n)"
[[ -d "$APP/.node_modules.candidate.1" ]] && bad "unexpected: deps park kept" || ok "real candidate park still removed alongside the refused paths"

printf '[atomic-deploy-rollback-leftover-reconcile] %s passed, %s failed\n' "$PASS" "$FAIL"
[[ "$FAIL" -eq 0 ]] || exit 1
