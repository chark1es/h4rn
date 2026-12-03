#!/usr/bin/env bash
# Copy rein's app icon into the generated iOS project.
#
# `tauri ios init` writes apps/mobile/src-tauri/gen/apple from Tauri's own
# template, scaffold icons included, and the tree is git-ignored and recreated
# by every init. The real icons live in apps/mobile/src-tauri/icons/ios (made
# by `tauri icon` from design/brand/app-icon-full-bleed.svg) and use the same
# file names as the template's AppIcon.appiconset, so this script copies them
# over the scaffold ones.
#
# Usage:
#   bun run --cwd apps/mobile tauri ios init --ci
#   scripts/mobile-ios-icons.sh
#
# Run it again after every `tauri ios init`; running it twice is harmless.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_DIR="${REPO_ROOT}/apps/mobile/src-tauri/icons/ios"
ICONSET="${REPO_ROOT}/apps/mobile/src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset"

[[ -d "${SOURCE_DIR}" ]] || {
  printf 'error: icons are missing at %s\n' "${SOURCE_DIR}" >&2
  exit 1
}
[[ -d "${ICONSET}" ]] || {
  printf 'error: %s is missing; run `tauri ios init` first\n' "${ICONSET}" >&2
  exit 1
}

cp -f "${SOURCE_DIR}"/*.png "${ICONSET}/"
printf 'copied the rein app icon into %s\n' "${ICONSET}"
