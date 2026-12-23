# shellcheck shell=bash
# The shell twin of no-real-launchctl.ts (read that one for the why). Put this
# directly after a .test.sh file's `set` line, before it names any script:
#
#   source "$(dirname "${BASH_SOURCE[0]}")/../setup/no-real-launchctl.sh"
export WATCHDOG_INSTALL_NO_LAUNCHCTL=1
PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")/bin" && pwd):$PATH"
export PATH
