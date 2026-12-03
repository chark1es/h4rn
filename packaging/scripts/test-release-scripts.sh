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
  "rein_${VERSION}_x64_en-US.msi" \
  "rein_${VERSION}_x64-setup.exe" \
  "rein_${VERSION}_aarch64.dmg" \
  "rein_${VERSION}_x64.dmg" \
  "rein_${VERSION}_amd64.deb" \
  "rein_${VERSION}_amd64.AppImage" \
  "rein_aarch64.app.tar.gz" \
  "rein_x64.app.tar.gz"; do
  printf '%s\n' "${name}" >"${DIST}/${name}"
done

# --- package-manager manifests --------------------------------------------
bash "${ROOT}/packaging/scripts/update-manifests.sh" \
  --version "${VERSION}" --dist "${DIST}" --out "${WORK}/out" >/dev/null

cask="${WORK}/out/homebrew/rein.rb"
grep -q 'arch arm: "aarch64", intel: "x64"' "${cask}" || fail "cask has no arch mapping"
grep -q "version \"${VERSION}\"" "${cask}" || fail "cask version"
grep -q "arm:   \"$(sha "${DIST}/rein_${VERSION}_aarch64.dmg")\"" "${cask}" || fail "cask arm sha256"
grep -q "intel: \"$(sha "${DIST}/rein_${VERSION}_x64.dmg")\"" "${cask}" || fail "cask intel sha256"
# The cask URL, expanded for each arch, must name the DMGs the release ships.
for arch in aarch64 x64; do
  [[ -f "${DIST}/rein_${VERSION}_${arch}.dmg" ]] || fail "no ${arch} DMG"
done
grep -q 'rein_#{version}_#{arch}.dmg' "${cask}" || fail "cask URL pattern"
# h4rn 1.x's cask installs h4rn.app; both must not be installed at once (ADR-066).
grep -q 'conflicts_with cask: "h4rn"' "${cask}" || fail "cask does not conflict with h4rn"
if command -v ruby >/dev/null 2>&1; then
  ruby -c "${cask}" >/dev/null || fail "cask is not valid Ruby"
fi

installer="${WORK}/out/winget/manifests/r/Rein/rein/${VERSION}/Rein.rein.installer.yaml"
grep -q "rein_${VERSION}_x64_en-US.msi" "${installer}" || fail "winget MSI URL"
grep -q "$(sha "${DIST}/rein_${VERSION}_x64_en-US.msi")" "${installer}" || fail "winget MSI sha256"
grep -q "$(sha "${DIST}/rein_${VERSION}_amd64.deb")" "${WORK}/out/aur/PKGBUILD" || fail "AUR deb sha256"
if grep -rqE '__[A-Z][A-Z0-9_]*__' "${WORK}/out"; then
  fail "unfilled placeholder in the rendered manifests"
fi

# A missing architecture must fail, not render half a cask.
mv "${DIST}/rein_${VERSION}_x64.dmg" "${WORK}/x64.dmg"
if bash "${ROOT}/packaging/scripts/update-manifests.sh" \
  --version "${VERSION}" --dist "${DIST}" --out "${WORK}/out2" >/dev/null 2>&1; then
  fail "update-manifests.sh accepted a release without the x64 DMG"
fi
mv "${WORK}/x64.dmg" "${DIST}/rein_${VERSION}_x64.dmg"

# --- updater manifest -------------------------------------------------------
for bundle in \
  "rein_${VERSION}_x64_en-US.msi" \
  "rein_${VERSION}_x64-setup.exe" \
  "rein_${VERSION}_amd64.deb" \
  "rein_${VERSION}_amd64.AppImage" \
  "rein_aarch64.app.tar.gz" \
  "rein_x64.app.tar.gz"; do
  printf 'sig-of-%s' "${bundle}" >"${DIST}/${bundle}.sig"
done

base="https://github.com/chark1es/rein/releases/download/v${VERSION}"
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
    "darwin-aarch64": "rein_aarch64.app.tar.gz",
    "darwin-aarch64-app": "rein_aarch64.app.tar.gz",
    "darwin-x86_64": "rein_x64.app.tar.gz",
    "darwin-x86_64-app": "rein_x64.app.tar.gz",
    "windows-x86_64": f"rein_{version}_x64_en-US.msi",
    "windows-x86_64-msi": f"rein_{version}_x64_en-US.msi",
    "windows-x86_64-nsis": f"rein_{version}_x64-setup.exe",
    "linux-x86_64": f"rein_{version}_amd64.AppImage",
    "linux-x86_64-appimage": f"rein_{version}_amd64.AppImage",
    "linux-x86_64-deb": f"rein_{version}_amd64.deb",
}
platforms = manifest["platforms"]
assert set(platforms) == set(expected), sorted(platforms)
for key, bundle in expected.items():
    assert platforms[key]["url"] == f"{base}/{bundle}", (key, platforms[key]["url"])
    assert platforms[key]["signature"] == f"sig-of-{bundle}", (key, platforms[key]["signature"])
PY

# Losing one macOS job's signature must fail the publish step.
rm "${DIST}/rein_x64.app.tar.gz.sig"
if bash "${ROOT}/packaging/scripts/generate-latest-json.sh" \
  --version "${VERSION}" --dist "${DIST}" --base-url "${base}" \
  --out "${WORK}/latest2.json" >/dev/null 2>&1; then
  fail "generate-latest-json.sh accepted a release without darwin-x86_64"
fi

# --- daemon archives -------------------------------------------------------
# Each target ships `reind-v…` and, for `h4rnd update` on h4rn 1.x, the same
# binary as `h4rnd-v…` with an `h4rnd` inside (ADR-066).
printf 'fake reind\n' >"${WORK}/reind"
REIN_VERSION="${VERSION}" REIN_DAEMON_BINARY="${WORK}/reind" \
  bash "${ROOT}/packaging/scripts/build-daemon-archives.sh" x86_64-unknown-linux-gnu "${WORK}/daemon" >/dev/null
new="${WORK}/daemon/reind-v${VERSION}-x86_64-unknown-linux-gnu.tar.gz"
old="${WORK}/daemon/h4rnd-v${VERSION}-x86_64-unknown-linux-gnu.tar.gz"
[[ -f "${new}" && -f "${new}.sha256" ]] || fail "no reind archive"
[[ -f "${old}" && -f "${old}.sha256" ]] || fail "no legacy h4rnd archive"
[[ "$(tar -xzOf "${new}" "reind-v${VERSION}-x86_64-unknown-linux-gnu/reind")" == "fake reind" ]] ||
  fail "reind archive binary"
[[ "$(tar -xzOf "${old}" "h4rnd-v${VERSION}-x86_64-unknown-linux-gnu/h4rnd")" == "fake reind" ]] ||
  fail "the legacy archive does not carry the same binary as h4rnd"
tar -tzf "${old}" | grep -q 'contrib/reind.service' || fail "legacy archive contrib"
(cd "${WORK}/daemon" && sha256sum -c --quiet ./*.sha256) || fail "archive checksums"

# --- macOS launch agent installer -----------------------------------------
# install.sh hands everything to `reind service install`, which carries h4rn
# 1.x's launch agent and its data folder over (ADR-066); it must not keep its
# own copy of those rules.
fake="${WORK}/fake-reind"
cat >"${fake}" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$@" >"${FAKE_ARGS}"
FAKE
chmod +x "${fake}"
FAKE_ARGS="${WORK}/args" HOME="${WORK}/home" \
  bash "${ROOT}/packaging/daemon/launchd/install.sh" "${fake}" --data-dir "${WORK}/data dir" --force
[[ "$(cat "${WORK}/args")" == "$(printf 'service\ninstall\n--data-dir\n%s\n--force' "${WORK}/data dir")" ]] ||
  fail "install.sh does not run reind service install with its options: $(cat "${WORK}/args")"
FAKE_ARGS="${WORK}/args" HOME="${WORK}/home" bash "${ROOT}/packaging/daemon/launchd/install.sh" "${fake}"
[[ "$(cat "${WORK}/args")" == "$(printf 'service\ninstall')" ]] || fail "install.sh without options"
[[ ! -e "${WORK}/home" ]] || fail "install.sh touched the home folder itself"
# Only flags: the default binary path is used and every flag is passed on.
# A copy whose default names the fake stands in for /usr/local/bin/reind.
sed "s#^BINARY=/usr/local/bin/reind\$#BINARY='${fake}'#" \
  "${ROOT}/packaging/daemon/launchd/install.sh" >"${WORK}/install-default.sh"
grep -q "^BINARY='${fake}'$" "${WORK}/install-default.sh" || fail "install.sh default binary line moved"
FAKE_ARGS="${WORK}/args" HOME="${WORK}/home" \
  bash "${WORK}/install-default.sh" --data-dir "${WORK}/data dir" --force
[[ "$(cat "${WORK}/args")" == "$(printf 'service\ninstall\n--data-dir\n%s\n--force' "${WORK}/data dir")" ]] ||
  fail "install.sh with only flags: $(cat "${WORK}/args")"
if [[ ! -e /usr/local/bin/reind ]]; then
  if err="$(bash "${ROOT}/packaging/daemon/launchd/install.sh" --force 2>&1)"; then
    fail "install.sh with only flags ran without a binary"
  fi
  [[ "${err}" == *"/usr/local/bin/reind is not executable"* ]] ||
    fail "install.sh with only flags did not look for the default binary: ${err}"
fi
if bash "${ROOT}/packaging/daemon/launchd/install.sh" "${WORK}/missing" 2>/dev/null; then
  fail "install.sh accepted a missing binary"
fi
if grep -q '^[^#]*\(mv \|ln -s\|launchctl\)' "${ROOT}/packaging/daemon/launchd/install.sh"; then
  fail "install.sh moves folders or drives launchctl itself"
fi

printf 'release scripts: ok\n'
