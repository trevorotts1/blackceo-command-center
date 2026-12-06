#!/usr/bin/env bash
# auto-bump-if-shipped-changed.sh -- every merge to main that changed SHIPPED
# code ends up tagged, with no agent in the loop.
#
# WHY THIS EXISTS (measured 2026-12-06)
# -------------------------------------
# auto-tag-on-merge.yml tags only when /version changed in the push. Six merges
# landed on main after v8.0.2 (2026-12-05) with no version bump, so all six
# shipped untagged -- and the fleet installs Command Center BY TAG. The measured
# cost of that gap: Onboarding cc-compat.json pinned v7.6.128 while CC main was
# 158 commits ahead of that tag. The tag was never missing by accident; it was
# missing because nothing created one when the change was not a release.
#
# WHAT IT DOES
# ------------
# Anchors on the newest release tag reachable from HEAD, not on the push range,
# so the untagged landings already sitting on main are paid off by the next push
# of any kind. Then:
#
#   HEAD is tagged                -> nothing to do.
#   /version is AHEAD of the tag  -> the bump already happened and only its tag
#                                    is missing: cut the tag, do not bump again.
#   shipped files changed         -> bump the patch version, roll every version
#      since that tag               location + both README tokens, add a
#                                    CHANGELOG heading, run the guards CI runs,
#                                    push the bump commit and tag it.
#   nothing shipped               -> nothing to do.
#
# The bump and the tag happen in ONE run because a push made with GITHUB_TOKEN
# starts no workflows, so handing the tag to auto-tag-on-merge.yml could never
# work. The version-vs-tag case is what makes it safe: a bump whose tag push
# failed can never mint a second patch on the next check-in, so it cannot loop.
#
# Repo root is resolved from the CALLER's working directory (`git rev-parse`),
# not this script's own location, so the unit test can point it at an isolated
# throwaway repo (same pattern as check-changelog-coverage-since-release.sh).
#
# Usage:
#   scripts/auto-bump-if-shipped-changed.sh [--remote origin] [--dry-run]
#
# Exit: 0 nothing due, or done. 1 a bump was due and a guard refused (nothing
# pushed). 2 usage / not a checkout.

set -euo pipefail

REMOTE="origin"
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --remote) REMOTE="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '1,38p' "$0"; exit 0 ;;
    *) echo "Unexpected argument: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

[ -f "$REPO_ROOT/version" ] || {
  echo "ERROR: $REPO_ROOT/version not found -- not a blackceo-command-center checkout?" >&2
  exit 2
}

# 0. Act only on the CURRENT tip of the remote branch. Two pushes landing close
# together start two runs; the older one checked out a sha that a newer run (or
# a newer bump) already moved past, and bumping it would push a non-fast-forward
# or, worse, re-bump from a stale base. The newer run owns the work -- every
# push reaches the tag-vs-version state below, so nothing is skipped by standing
# down here.
git fetch --quiet "$REMOTE" main 2>/dev/null || true
TIP=$(git rev-parse --verify --quiet "refs/remotes/${REMOTE}/main" \
      || git rev-parse --verify --quiet FETCH_HEAD || true)
if [ -n "$TIP" ] && [ "$(git rev-parse HEAD)" != "$TIP" ]; then
  echo "HEAD is not ${REMOTE}/main (a newer push owns this work) -- no bump due."
  exit 0
fi

CURRENT_VER=$(head -1 version | tr -d '[:space:]')
case "$CURRENT_VER" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "ERROR: /version is '$CURRENT_VER', not vX.Y.Z. Refusing to act." >&2; exit 1 ;;
esac

# semver compare on vX.Y.Z: prints gt / eq / lt for "$1 vs $2".
ver_cmp() {
  local a=${1#v} b=${2#v} a1 a2 a3 b1 b2 b3
  IFS=. read -r a1 a2 a3 <<<"$a"
  IFS=. read -r b1 b2 b3 <<<"$b"
  if [ "$a1" -ne "$b1" ]; then [ "$a1" -gt "$b1" ] && echo gt || echo lt; return; fi
  if [ "$a2" -ne "$b2" ]; then [ "$a2" -gt "$b2" ] && echo gt || echo lt; return; fi
  if [ "$a3" -ne "$b3" ]; then [ "$a3" -gt "$b3" ] && echo gt || echo lt; return; fi
  echo eq
}

# 1. HEAD already carries the current version's tag.
if git tag --points-at HEAD | grep -qx "$CURRENT_VER"; then
  echo "HEAD already carries tag $CURRENT_VER -- no bump due."
  exit 0
fi

# 1b. This push carried a hand-authored version bump: auto-tag-on-merge.yml owns
# the tag for it, and both workflows fire on the same push. Without this, a
# release push races that workflow to publish the same tag name, and one of the
# two goes red on a correct release. If that workflow ever fails to cut the tag,
# the next push meets the "version ahead of the tag" case below and heals it.
PUSH_BASE="${GITHUB_EVENT_BEFORE:-}"
if [ -n "$PUSH_BASE" ] && git cat-file -e "${PUSH_BASE}^{commit}" 2>/dev/null \
   && git merge-base --is-ancestor "$PUSH_BASE" HEAD 2>/dev/null; then
  if git diff --name-only "$PUSH_BASE" HEAD | grep -qx 'version'; then
    echo "This push changed /version -- auto-tag-on-merge.yml owns its tag. No bump due."
    exit 0
  fi
fi

# 2. The newest release tag reachable from HEAD (creation-date order: this
# repo's clone history carries a foreign v21-v25 epoch that version-sort ranks
# above the real v7/v8 line).
BASE_TAG=$(git for-each-ref --merged HEAD --sort=-v:refname --sort=-creatordate \
             --format='%(refname:short)' refs/tags \
           | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed -n 1p || true)

TAG_VER=""
if [ -n "$BASE_TAG" ]; then
  TAG_VER=$(git show "${BASE_TAG}^{commit}:version" 2>/dev/null | sed -n 1p | tr -d '[:space:]' || true)
  case "$TAG_VER" in v[0-9]*.[0-9]*.[0-9]*) ;; *) TAG_VER="" ;; esac
fi

# 3. /version already ahead of the newest tag: the bump happened, only its tag
# is missing (a failed tag push, or a hand-authored bump auto-tag raced). Cut
# the tag for what HEAD already says. Never bump here -- that is the loop.
if [ -n "$TAG_VER" ]; then
  case "$(ver_cmp "$CURRENT_VER" "$TAG_VER")" in
    gt)
      echo "/version $CURRENT_VER is ahead of the newest tag $BASE_TAG: bump already done, only the tag is missing."
      if [ "$DRY_RUN" -eq 1 ]; then
        echo "DRY RUN: would tag $CURRENT_VER at HEAD. Nothing written."
        exit 0
      fi
      exec "$REPO_ROOT/scripts/push-version-tag.sh" "$CURRENT_VER" "$(git rev-parse HEAD)" --remote "$REMOTE"
      ;;
    lt)
      echo "ERROR: /version $CURRENT_VER is BEHIND the newest tag $BASE_TAG ($TAG_VER). Refusing to act." >&2
      exit 1
      ;;
  esac
fi

# 4. What changed since the newest tag (or since the first commit if none).
if [ -n "$BASE_TAG" ]; then
  RANGE="${BASE_TAG}..HEAD"
  BASE_DESC="since $BASE_TAG"
else
  RANGE="$(git rev-list --max-parents=0 HEAD | tail -1)..HEAD"
  BASE_DESC="since the first commit (no release tag yet)"
fi

CHANGED=$(git diff --name-only $RANGE || true)
if [ -z "$CHANGED" ]; then
  echo "No tracked file changed $BASE_DESC -- no bump due."
  exit 0
fi

# 5. Shipped = what a box runs. Allowlisted as NON-shipped: docs, tests, CI,
# evidence, quality-control and control ledgers, and any Markdown file. A
# false positive here costs one patch bump; a false negative is the bug this
# script exists to kill, so the list errs toward bumping.
SHIPPED=$(printf '%s\n' "$CHANGED" \
  | grep -Evx 'version|package\.json|package-lock\.json|CHANGELOG\.md|README\.md' \
  | grep -Ev '^(docs/|tests/|evidence/|QUALITY-CONTROL/|CONTROL/|\.github/)' \
  | grep -Ev '\.md$' || true)
if [ -z "$SHIPPED" ]; then
  echo "Changed files $BASE_DESC are all non-shipped (docs/tests/CI/bookkeeping) -- no bump due."
  exit 0
fi

# 6. Next patch version.
IFS=. read -r VMAJOR VMINOR VPATCH <<<"${CURRENT_VER#v}"
case "${VMAJOR}${VMINOR}${VPATCH}" in
  ''|*[!0-9]*) echo "ERROR: /version '$CURRENT_VER' has a non-numeric part. Refusing to bump." >&2; exit 1 ;;
esac
NEXT="v${VMAJOR}.${VMINOR}.$((VPATCH + 1))"

echo "Shipped files changed $BASE_DESC with no version bump:"
while IFS= read -r f; do [ -n "$f" ] && echo "   $f"; done <<<"$SHIPPED"
echo "Next patch version: $CURRENT_VER -> $NEXT"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "DRY RUN: would bump to $NEXT and tag it. Nothing written."
  exit 0
fi

# 7. CHANGELOG heading first: bump-version.sh refuses to finish unless the top
# heading already names the target, and version-consistency.yml compares them.
BULLETS=$(git log -n 50 --first-parent --format='- %s' $RANGE || true)
{
  echo "## [$NEXT] - $(date -u +%Y-%m-%d) - Auto-tagged: shipped changes merged ${BASE_DESC}"
  echo ""
  printf '%s\n' "$BULLETS"
  echo ""
  cat CHANGELOG.md
} > CHANGELOG.md.bump
mv CHANGELOG.md.bump CHANGELOG.md

# 8. Roll every version location + both README tokens.
bash "$REPO_ROOT/scripts/bump-version.sh" "$NEXT"

# 9. The guards CI would run on this commit, run here instead (a GITHUB_TOKEN
# push starts no workflows), so an untruthful bump never reaches main.
bash "$REPO_ROOT/scripts/bump-version.sh" --check
bash "$REPO_ROOT/scripts/check-readme-current-release.sh"

# 10. Commit, push, tag.
git config user.name "Trevor Otts"
git config user.email "trevor@blackceo.com"
git add version package.json package-lock.json README.md CHANGELOG.md
if git diff --cached --quiet; then
  echo "Bump produced no staged change -- no bump due."
  exit 0
fi
git commit -q -m "Auto-tag: $NEXT for shipped changes merged ${BASE_DESC}"
git push --quiet "$REMOTE" "HEAD:refs/heads/main"
echo "Pushed the $NEXT bump commit to $REMOTE/main."
exec "$REPO_ROOT/scripts/push-version-tag.sh" "$NEXT" "$(git rev-parse HEAD)" --remote "$REMOTE"
