#!/usr/bin/env bash
# Self-test for scripts/auto-bump-if-shipped-changed.sh.
#
# Proves BOTH answers on the same instrument: a shipped landing gets a bump AND
# an annotated tag; a docs-only landing gets neither. Then it proves the two
# guards that stand between this script and an outage:
#
#   - version ahead of tag  -> it cuts the missing tag and does NOT bump again.
#     A failed tag push leaves main in exactly that state, and without this
#     case every check-in would mint another patch tag, forever.
#   - version behind tag    -> it refuses, loudly, instead of bumping down.
#
# Runs entirely in a throwaway repo with a local bare `origin`; touches the
# real repo only to copy the four scripts under test.
set -u
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
SRC="$(pwd)"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  ok   - %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL - %s\n' "$1"; }
finish() { printf '[auto-bump-if-shipped-changed] %s passed, %s failed\n' "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]; }

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

# ---- Fixture: a bare origin + a clone with only what the script touches -----
git init -q --bare "$TMP/origin.git"
mkdir -p "$TMP/repo/scripts" "$TMP/repo/src"
cd "$TMP/repo"
git init -q
git config user.email test@example.com
git config user.name test
for s in bump-version.sh check-readme-current-release.sh push-version-tag.sh auto-bump-if-shipped-changed.sh; do
  cp "$SRC/scripts/$s" "scripts/$s"
done
echo v1.0.0 > version
printf '{\n  "name": "fixture",\n  "version": "1.0.0"\n}\n' > package.json
printf '{\n  "name": "fixture",\n  "version": "1.0.0",\n  "packages": {\n    "": {\n      "version": "1.0.0"\n    }\n  }\n}\n' > package-lock.json
printf '## [v1.0.0] - 2026-01-01 - first\n\n- first\n' > CHANGELOG.md
printf '# fixture\n\n**Current release: v1.0.0 (2026-01-01)** ok.\n\nThe highlights below describe earlier releases. The current release is v1.0.0; see CHANGELOG.md.\n' > README.md
echo one > src/app.txt
git add -A && git commit -q -m "v1.0.0 release"
git tag -a v1.0.0 -m "Release v1.0.0"
git remote add origin "$TMP/origin.git"
git push -q origin HEAD:refs/heads/main --tags
git checkout -q -B main origin/main
git fetch -q origin --tags

run() { GITHUB_EVENT_BEFORE="" bash scripts/auto-bump-if-shipped-changed.sh --remote origin 2>&1; }
land() { git commit -qam "$1" && git push -q origin HEAD:refs/heads/main; }

# ---- 1. Docs-only landing right after the tag: no bump --------------------
mkdir -p docs
echo "note" > docs/note.txt
git add docs/note.txt && git commit -qm "docs: add note" && git push -q origin HEAD:refs/heads/main
out=$(run); rc=$?
if [ $rc -eq 0 ] && printf '%s' "$out" | grep -q "non-shipped"; then
  ok "docs-only landing: no bump (said so)"
else
  bad "docs-only landing was bumped or misreported -- rc=$rc, output:"; sed 's/^/       /' <<<"$out"
fi
[ "$(head -1 version)" = "v1.0.0" ] && ok "docs-only landing left /version at v1.0.0" \
                                     || bad "docs-only landing changed /version to $(head -1 version)"
git tag --points-at HEAD | grep -qx v1.0.1 && bad "a tag was cut for a docs-only landing" \
                                            || ok "no tag cut for a docs-only landing"

# ---- 2. Shipped landing: bumps AND tags -----------------------------------
echo two > src/app.txt
land "fix(src): change what a box runs"
out=$(run); rc=$?
if [ $rc -eq 0 ] && [ "$(head -1 version)" = "v1.0.1" ]; then
  ok "shipped landing bumped /version to v1.0.1"
else
  bad "shipped landing did not bump (rc=$rc, version=$(head -1 version)) -- output:"; sed 's/^/       /' <<<"$out"
fi
if git tag -l v1.0.1 | grep -qx v1.0.1 && [ "$(git cat-file -t v1.0.1)" = "tag" ]; then
  ok "shipped landing produced annotated tag v1.0.1"
else
  bad "no annotated tag v1.0.1 after the shipped landing -- output:"; sed 's/^/       /' <<<"$out"
fi
if bash scripts/bump-version.sh --check >/dev/null 2>&1; then
  ok "all five version locations agree after the bump"
else
  bad "version locations disagree after the bump"; bash scripts/bump-version.sh --check 2>&1 | sed 's/^/       /'
fi
if [ "$(git rev-parse v1.0.1^{commit})" = "$(git rev-parse HEAD)" ]; then
  ok "tag points at the bump commit"
else
  bad "tag v1.0.1 does not point at the bump commit"
fi

# ---- 3. Idempotent: the bump's own push does not bump again ---------------
out=$(run); rc=$?
if [ $rc -eq 0 ] && [ "$(head -1 version)" = "v1.0.1" ]; then
  ok "re-running on the bump's own commit changes nothing (no loop)"
else
  bad "LOOP: the bump's own commit moved version to $(head -1 version) -- output:"; sed 's/^/       /' <<<"$out"
fi

# ---- 4. MUTATION PROOF: bump commit present, its tag push FAILED ----------
# The exact state a failed tag push leaves: /version ahead of the newest tag,
# no tag on HEAD. It must cut the tag and NOT bump a second time.
git tag -d v1.0.1 >/dev/null
out=$(run); rc=$?
if [ $rc -eq 0 ] && [ "$(head -1 version)" = "v1.0.1" ] \
   && git tag -l v1.0.1 | grep -qx v1.0.1; then
  ok "mutation proof: untagged bump commit re-cuts the tag without a second bump"
else
  bad "LOOP: untagged bump commit bumped again or failed (rc=$rc, version=$(head -1 version)) -- output:"; sed 's/^/       /' <<<"$out"
fi
if [ "$(head -1 version)" = "v1.0.1" ] && [ "$(git cat-file -t v1.0.1 2>/dev/null)" = "tag" ]; then
  ok "tag v1.0.1 now exists as an annotated tag at HEAD"
else
  bad "tag v1.0.1 still missing after the re-cut"
fi

# ---- 5. A push that itself changed /version: auto-tag-on-merge owns the tag -
# Both workflows fire on a release push; this one must stand down or they race
# to publish the same tag name and one goes red on a correct release.
BEFORE=$(git rev-parse HEAD)
bash scripts/bump-version.sh v1.0.2 >/dev/null
git commit -qam "v1.0.2 release (hand-authored)" && git push -q origin HEAD:refs/heads/main
out=$(GITHUB_EVENT_BEFORE="$BEFORE" bash scripts/auto-bump-if-shipped-changed.sh --remote origin 2>&1); rc=$?
if [ $rc -eq 0 ] && [ "$(head -1 version)" = "v1.0.2" ] \
   && printf '%s' "$out" | grep -q "auto-tag-on-merge.yml owns its tag"; then
  ok "a push that changed /version stands down for auto-tag-on-merge.yml"
else
  bad "a version-carrying push was bumped (rc=$rc, version=$(head -1 version)) -- output:"; sed 's/^/       /' <<<"$out"
fi

# ---- 6. /version BEHIND the newest tag: refuse, do not bump down ----------
# Build a truthful v1.5.0 release (commit carrying v1.5.0, tagged v1.5.0), then
# land a commit that puts /version BACK to v1.0.1. That is a real drift state
# and the script must refuse rather than bump from a stale base.
bash scripts/bump-version.sh v1.5.0 >/dev/null
git commit -qam "v1.5.0 release" && git tag -a v1.5.0 -m "Release v1.5.0" \
  && git push -q origin HEAD:refs/heads/main --tags
printf 'v1.0.1\n' > version
printf '{\n  "name": "fixture",\n  "version": "1.0.1"\n}\n' > package.json
git commit -qam "revert version to v1.0.1 (drift fixture)" && git push -q origin HEAD:refs/heads/main
out=$(run); rc=$?
if [ $rc -ne 0 ] && printf '%s' "$out" | grep -q "BEHIND"; then
  ok "refuses when /version is behind the newest tag"
else
  bad "did not refuse a behind-tag state -- rc=$rc, output:"; sed 's/^/       /' <<<"$out"
fi
[ "$(head -1 version)" = "v1.0.1" ] && ok "behind-tag refusal left /version untouched" \
                                    || bad "behind-tag refusal moved /version to $(head -1 version)"

finish
