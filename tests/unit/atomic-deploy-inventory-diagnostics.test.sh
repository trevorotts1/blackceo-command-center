#!/usr/bin/env bash
#
# atomic-deploy-inventory-diagnostics.test.sh
#
# Regression for a client box rebuild failure (2026-12-06): atomic-deploy
# stopped with "Failed to compute the candidate source inventory" and nothing
# said WHICH path/command failed, because _ccbi_inventory_digest sent every
# error to /dev/null. Then the EXIT cleanup printed a second, confusing
# "mv: cannot stat .atomic-deploy-transaction.json".
#
#   D1  healthy tree: digest succeeds, rc 0, empty stderr, no temp-file leak
#   D2  a hash failure names the failing PATH and the tool message on stderr,
#       returns 4, and leaks no temp file
#   D3  a TRANSIENT hash failure (fails once, then works) is retried and the
#       digest matches the healthy one
#   D4  receipt archive tolerates a receipt that vanished between -f and mv
#       (no "cannot stat" noise, returns 0)
#
# Run: bash tests/unit/atomic-deploy-inventory-diagnostics.test.sh

set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../setup/no-real-launchctl.sh"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INV_LIB="$REPO_ROOT/scripts/lib/build-inventory.sh"
ATOMIC_DEPLOY="$REPO_ROOT/scripts/atomic-deploy.sh"
FAILS=0
ok()   { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; FAILS=$((FAILS + 1)); }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export TMPDIR="$WORK/tmp"; mkdir -p "$TMPDIR"

TREE="$WORK/tree"
mkdir -p "$TREE/src/lib" "$TREE/public"
printf 'a\n' > "$TREE/src/lib/a.ts"
printf 'b\n' > "$TREE/src/lib/b.ts"
printf 'p\n' > "$TREE/public/p.txt"
printf '{}\n' > "$TREE/package.json"

# shellcheck source=../../scripts/lib/build-inventory.sh
source "$INV_LIB"

# D1
good="$(_ccbi_inventory_digest "$TREE" 2>"$WORK/d1.err")"; rc=$?
if [[ $rc -eq 0 && ${#good} -eq 64 && ! -s "$WORK/d1.err" && -z "$(ls -A "$TMPDIR")" ]]; then ok "D1 healthy digest, silent, no temp leak"; else fail "D1 rc=$rc digest='$good' err='$(cat "$WORK/d1.err")' tmp='$(ls -A "$TMPDIR")'"; fi

# Stub sha256sum that fails for one path (and shadows shasum too).
STUB="$WORK/stub"; mkdir -p "$STUB"
REAL_SHA="$(command -v sha256sum || true)"; REAL_SHASUM="$(command -v shasum || true)"
cat > "$STUB/sha256sum" <<STUBEOF
#!/usr/bin/env bash
if [[ "\${@: -1}" == "src/lib/b.ts" ]]; then
  n=0; [[ -f "$WORK/count" ]] && n=\$(cat "$WORK/count")
  n=\$((n + 1)); echo \$n > "$WORK/count"
  if [[ "\${STUB_MODE:-always}" == "always" || \$n -le 1 ]]; then
    echo "sha256sum: src/lib/b.ts: Input/output error" >&2; exit 1
  fi
fi
if [[ -n "$REAL_SHA" ]]; then exec "$REAL_SHA" "\$@"; else exec "$REAL_SHASUM" -a 256 "\$@"; fi
STUBEOF
chmod +x "$STUB/sha256sum"
cp "$STUB/sha256sum" "$STUB/shasum.real" 2>/dev/null

# D2
rm -f "$WORK/count"
out="$(PATH="$STUB:$PATH" STUB_MODE=always _ccbi_inventory_digest "$TREE" 2>"$WORK/d2.err")"; rc=$?
if [[ $rc -eq 4 && -z "$out" ]] && grep -q 'src/lib/b.ts' "$WORK/d2.err" && grep -q 'Input/output error' "$WORK/d2.err" && [[ -z "$(ls -A "$TMPDIR")" ]]; then
  ok "D2 names failing path + tool message, rc 4, no temp leak"
else
  fail "D2 rc=$rc out='$out' err='$(cat "$WORK/d2.err")' tmp='$(ls -A "$TMPDIR")'"
fi

# D3
rm -f "$WORK/count"
out="$(PATH="$STUB:$PATH" STUB_MODE=once _ccbi_inventory_digest "$TREE" 2>"$WORK/d3.err")"; rc=$?
if [[ $rc -eq 0 && "$out" == "$good" ]]; then ok "D3 transient hash failure retried, same digest"; else fail "D3 rc=$rc out='$out' good='$good' err='$(cat "$WORK/d3.err")'"; fi

# D4: extract the archive helper from atomic-deploy.sh and race the receipt away.
APP_DIR="$WORK/app"; mkdir -p "$APP_DIR"
TRANSACTION_RECEIPT="$APP_DIR/.atomic-deploy-transaction.json"
_log() { :; }
eval "$(awk '/^_ccbi_archive_transaction_receipt\(\)/{f=1} f{print} f&&/^}/{exit}' "$ATOMIC_DEPLOY")"
printf '{}' > "$TRANSACTION_RECEIPT"
mv() { rm -f "$TRANSACTION_RECEIPT"; command mv "$@"; }   # receipt vanishes just before the real mv
msg="$(_ccbi_archive_transaction_receipt race 2>&1)"; rc=$?
unset -f mv
if [[ $rc -eq 0 && "$msg" != *"cannot stat"* ]]; then ok "D4 vanished receipt is not a second error"; else fail "D4 rc=$rc msg='$msg'"; fi

if [[ $FAILS -ne 0 ]]; then printf '%s test(s) failed\n' "$FAILS"; exit 1; fi
printf 'all inventory-diagnostics tests passed\n'
