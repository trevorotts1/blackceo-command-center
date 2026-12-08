#!/usr/bin/env bash
# Event-driven pin following: the moment a push to main has produced a version
# tag, tell the Onboarding repo to run its Command Center pin follower NOW,
# instead of waiting for its hourly schedule (GitHub silently skipped that
# schedule for 9-11 hours on 2026-12-06/07, leaving the pin stale).
#
# A push made with GITHUB_TOKEN starts no workflows, so a tag pushed by the
# auto-tag workflows cannot trigger anything by itself; this explicit
# dispatch is the hand-off. It needs a token that may dispatch workflows in
# another repo: the repository secret PIN_FOLLOW_DISPATCH_TOKEN, passed in
# as GH_TOKEN. When it is missing this prints a warning and exits 0 -- it
# must never fail main. The follower's own hourly schedule stays as backup.
#
# Usage: dispatch-cc-pin-follower.sh   (env: GH_TOKEN)
set -u
TARGET_REPO="trevorotts1/openclaw-onboarding"
TARGET_WORKFLOW="cc-pin-follow.yml"

if [ -z "${GH_TOKEN:-}" ]; then
  echo "::warning::PIN_FOLLOW_DISPATCH_TOKEN secret is not set; skipping the instant dispatch of ${TARGET_REPO} ${TARGET_WORKFLOW}. The hourly schedule is the only follower until it is added."
  exit 0
fi
if gh workflow run "$TARGET_WORKFLOW" -R "$TARGET_REPO" --ref main; then
  echo "Dispatched ${TARGET_REPO} ${TARGET_WORKFLOW}."
else
  echo "::warning::Could not dispatch ${TARGET_REPO} ${TARGET_WORKFLOW} (token lacks actions:write there?). Hourly schedule remains the backup."
fi
exit 0
