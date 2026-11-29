#!/usr/bin/env bash
# Exercise the release-asset scripts against a fake artifact directory.
#
#   packaging/scripts/test-release-scripts.sh
#
# Runs update-manifests.sh and generate-latest-json.sh over files named the
# way the release jobs name them (per-architecture macOS DMGs and updater
# bundles), and checks what they write. CI's packaging job runs it, so a
# template or asset-name change fails on the pull request instead of at release.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

VERSION="9.8.7"
DIST="${WORK}/dist"
mkdir -p "${DIST}"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

sha() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Distinct contents, so every checksum differs.
for name in \
  "h4rn_${VERSION}_x64_en-US.msi" \
  "h4rn_${VERSION}_x64-setup.exe" \
  "h4rn_${VERSION}_aarch64.dmg" \
  "h4rn_${VERSION}_x64.dmg" \
  "h4rn_${VERSION}_amd64.deb" \
  "h4rn_${VERSION}_amd64.AppImage" \
  "h4rn_aarch64.app.tar.gz" \
  "h4rn_x64.app.tar.gz"; do
  printf '%s\n' "${name}" >"${DIST}/${name}"
done

# --- package-manager manifests --------------------------------------------
bash "${ROOT}/packaging/scripts/update-manifests.sh" \
  --version "${VERSION}" --dist "${DIST}" --out "${WORK}/out" >/dev/null

cask="${WORK}/out/homebrew/h4rn.rb"
grep -q 'arch arm: "aarch64", intel: "x64"' "${cask}" || fail "cask has no arch mapping"
grep -q "version \"${VERSION}\"" "${cask}" || fail "cask version"
grep -q "arm:   \"$(sha "${DIST}/h4rn_${VERSION}_aarch64.dmg")\"" "${cask}" || fail "cask arm sha256"
grep -q "intel: \"$(sha "${DIST}/h4rn_${VERSION}_x64.dmg")\"" "${cask}" || fail "cask intel sha256"
# The cask URL, expanded for each arch, must name the DMGs the release ships.
for arch in aarch64 x64; do
  [[ -f "${DIST}/h4rn_${VERSION}_${arch}.dmg" ]] || fail "no ${arch} DMG"
done
grep -q 'h4rn_#{version}_#{arch}.dmg' "${cask}" || fail "cask URL pattern"
if command -v ruby >/dev/null 2>&1; then
  ruby -c "${cask}" >/dev/null || fail "cask is not valid Ruby"
fi

installer="${WORK}/out/winget/manifests/h/H4rn/h4rn/${VERSION}/H4rn.h4rn.installer.yaml"
grep -q "h4rn_${VERSION}_x64_en-US.msi" "${installer}" || fail "winget MSI URL"
grep -q "$(sha "${DIST}/h4rn_${VERSION}_x64_en-US.msi")" "${installer}" || fail "winget MSI sha256"
grep -q "$(sha "${DIST}/h4rn_${VERSION}_amd64.deb")" "${WORK}/out/aur/PKGBUILD" || fail "AUR deb sha256"
if grep -rqE '__[A-Z][A-Z0-9_]*__' "${WORK}/out"; then
  fail "unfilled placeholder in the rendered manifests"
fi

# A missing architecture must fail, not render half a cask.
mv "${DIST}/h4rn_${VERSION}_x64.dmg" "${WORK}/x64.dmg"
if bash "${ROOT}/packaging/scripts/update-manifests.sh" \
  --version "${VERSION}" --dist "${DIST}" --out "${WORK}/out2" >/dev/null 2>&1; then
  fail "update-manifests.sh accepted a release without the x64 DMG"
fi
mv "${WORK}/x64.dmg" "${DIST}/h4rn_${VERSION}_x64.dmg"

# --- updater manifest -------------------------------------------------------
for bundle in \
  "h4rn_${VERSION}_x64_en-US.msi" \
  "h4rn_${VERSION}_x64-setup.exe" \
  "h4rn_${VERSION}_amd64.deb" \
  "h4rn_${VERSION}_amd64.AppImage" \
  "h4rn_aarch64.app.tar.gz" \
  "h4rn_x64.app.tar.gz"; do
  printf 'sig-of-%s' "${bundle}" >"${DIST}/${bundle}.sig"
done

base="https://github.com/chark1es/h4rn/releases/download/v${VERSION}"
bash "${ROOT}/packaging/scripts/generate-latest-json.sh" \
  --version "${VERSION}" --dist "${DIST}" --base-url "${base}" \
  --out "${WORK}/latest.json" >/dev/null

python3 - "${WORK}/latest.json" "${VERSION}" "${base}" <<'PY'
import json
import sys

path, version, base = sys.argv[1:]
manifest = json.load(open(path, encoding="utf-8"))
assert manifest["version"] == version, manifest["version"]
assert manifest["pub_date"].endswith("Z"), manifest["pub_date"]
expected = {
    "darwin-aarch64": "h4rn_aarch64.app.tar.gz",
    "darwin-aarch64-app": "h4rn_aarch64.app.tar.gz",
    "darwin-x86_64": "h4rn_x64.app.tar.gz",
    "darwin-x86_64-app": "h4rn_x64.app.tar.gz",
    "windows-x86_64": f"h4rn_{version}_x64_en-US.msi",
    "windows-x86_64-msi": f"h4rn_{version}_x64_en-US.msi",
    "windows-x86_64-nsis": f"h4rn_{version}_x64-setup.exe",
    "linux-x86_64": f"h4rn_{version}_amd64.AppImage",
    "linux-x86_64-appimage": f"h4rn_{version}_amd64.AppImage",
    "linux-x86_64-deb": f"h4rn_{version}_amd64.deb",
}
platforms = manifest["platforms"]
assert set(platforms) == set(expected), sorted(platforms)
for key, bundle in expected.items():
    assert platforms[key]["url"] == f"{base}/{bundle}", (key, platforms[key]["url"])
    assert platforms[key]["signature"] == f"sig-of-{bundle}", (key, platforms[key]["signature"])
PY

# Losing one macOS job's signature must fail the publish step.
rm "${DIST}/h4rn_x64.app.tar.gz.sig"
if bash "${ROOT}/packaging/scripts/generate-latest-json.sh" \
  --version "${VERSION}" --dist "${DIST}" --base-url "${base}" \
  --out "${WORK}/latest2.json" >/dev/null 2>&1; then
  fail "generate-latest-json.sh accepted a release without darwin-x86_64"
fi

printf 'release scripts: ok\n'
