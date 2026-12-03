#!/usr/bin/env bash
# Install the rein daemon as a per-user launch agent on macOS.
#
#   packaging/daemon/launchd/install.sh [/usr/local/bin/reind]
#
# The plist template contains __HOME__ because launchd does not expand `~`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
BINARY="${1:-/usr/local/bin/reind}"
PLIST_DIR="${HOME}/Library/LaunchAgents"
LOG_DIR="${HOME}/Library/Logs/rein"
LABEL="dev.rein.reind"

[[ -x "${BINARY}" ]] || {
  printf 'error: %s is not executable; pass the reind path as the first argument\n' "${BINARY}" >&2
  exit 1
}

# h4rn 1.x's launch agent (ADR-066). Stop it first so two daemons never share
# the port, then carry its data and log folders over to the rein names. The
# old data path is left as a link, so a daemon rolled back to 1.x still finds
# its data. An existing rein folder is never overwritten. `reind service
# install` does the same.
LEGACY_LABEL="dev.h4rn.h4rnd"
DATA_DIR="${HOME}/.local/share/rein"
LEGACY_DATA_DIR="${HOME}/.local/share/h4rn"
LEGACY_LOG_DIR="${HOME}/Library/Logs/h4rn"
if [[ -f "${PLIST_DIR}/${LEGACY_LABEL}.plist" ]]; then
  launchctl bootout "gui/$(id -u)/${LEGACY_LABEL}" 2>/dev/null || true
  rm -f "${PLIST_DIR}/${LEGACY_LABEL}.plist"
  printf 'stopped h4rn launch agent %s\n' "${LEGACY_LABEL}"
fi
if [[ -d "${LEGACY_DATA_DIR}" && ! -L "${LEGACY_DATA_DIR}" && ! -e "${DATA_DIR}" ]]; then
  mkdir -p "$(dirname "${DATA_DIR}")"
  mv "${LEGACY_DATA_DIR}" "${DATA_DIR}"
  ln -s "${DATA_DIR}" "${LEGACY_DATA_DIR}"
  printf 'moved %s to %s\n' "${LEGACY_DATA_DIR}" "${DATA_DIR}"
fi
if [[ -d "${LEGACY_LOG_DIR}" && ! -e "${LOG_DIR}" ]]; then
  mv "${LEGACY_LOG_DIR}" "${LOG_DIR}"
fi

mkdir -p "${PLIST_DIR}" "${LOG_DIR}"
sed -e "s|__HOME__|${HOME}|g" \
  -e "s|/usr/local/bin/reind|${BINARY}|g" \
  "${ROOT}/packaging/daemon/launchd/dev.rein.reind.plist" \
  >"${PLIST_DIR}/${LABEL}.plist"

launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "${PLIST_DIR}/${LABEL}.plist"
launchctl kickstart -k "gui/$(id -u)/${LABEL}"

printf 'installed %s\n' "${PLIST_DIR}/${LABEL}.plist"
printf 'logs: %s\n' "${LOG_DIR}"
