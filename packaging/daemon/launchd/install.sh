#!/usr/bin/env bash
# Install the rein daemon as a per-user launch agent on macOS.
#
#   packaging/daemon/launchd/install.sh [/usr/local/bin/reind] [--data-dir PATH] [--force]
#
# This runs `reind service install`, which writes
# ~/Library/LaunchAgents/dev.rein.reind.plist from dev.rein.reind.plist and
# starts it. Rerunning it keeps the data folder the installed agent uses.
#
# It also replaces h4rn 1.x's launch agent (ADR-066). The daemon reads the data
# folder that agent used before stopping it, so the data always comes along:
# `~/.local/share/h4rn` (even a symlink to another disk) moves to
# `~/.local/share/rein` with a link left at the old path for a 1.x rollback,
# and any other folder is kept as it is. With the old agent already removed,
# the daemon still finds ~/.local/share/h4rn when it holds data. Doing this in
# the daemon keeps one copy of those rules.
set -euo pipefail

# The binary is optional: when the first argument is a flag (or there is
# none), the default path is used and every argument goes to the daemon.
BINARY=/usr/local/bin/reind
if [[ $# -gt 0 && "$1" != -* ]]; then
  BINARY="$1"
  shift
fi

[[ -x "${BINARY}" ]] || {
  printf 'error: %s is not executable; pass the reind path as the first argument\n' "${BINARY}" >&2
  exit 1
}

exec "${BINARY}" service install "$@"
