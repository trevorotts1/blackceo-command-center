#!/usr/bin/env bash
# Guard: pushing a version tag to main must instantly dispatch the Onboarding
# Command Center pin follower (event-driven, hourly schedule only a backup).
set -u
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  ok   - %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL - %s\n' "$1"; }
S=scripts/dispatch-cc-pin-follower.sh
[ -x "$S" ] && ok "dispatch script exists and is executable" || bad "dispatch script missing"
grep -q 'TARGET_REPO="trevorotts1/openclaw-onboarding"' "$S" && ok "targets trevorotts1/openclaw-onboarding" || bad "wrong target repo"
grep -q 'TARGET_WORKFLOW="cc-pin-follow.yml"' "$S" && ok "targets cc-pin-follow.yml" || bad "wrong target workflow"
grep -q 'gh workflow run "\$TARGET_WORKFLOW" -R "\$TARGET_REPO"' "$S" && ok "uses workflow_dispatch via gh" || bad "no dispatch call"
for w in auto-bump-tag-on-merge auto-tag-on-merge; do
  f=.github/workflows/$w.yml
  grep -q 'bash scripts/dispatch-cc-pin-follower.sh' "$f" && ok "$w runs the dispatch step" || bad "$w lacks the dispatch step"
  grep -q 'secrets.PIN_FOLLOW_DISPATCH_TOKEN' "$f" && ok "$w reads PIN_FOLLOW_DISPATCH_TOKEN" || bad "$w lacks the token"
  grep -q 'continue-on-error: true' "$f" && ok "$w dispatch step cannot fail main" || bad "$w step can fail main"
done
# Missing secret must warn and exit 0.
out=$(env -u GH_TOKEN bash "$S" 2>&1); rc=$?
{ [ "$rc" = 0 ] && printf '%s' "$out" | grep -q '::warning::'; } && ok "missing secret warns and exits 0" || bad "missing secret not handled (rc=$rc)"
echo "$PASS passed, $FAIL failed"; [ "$FAIL" = 0 ]
