#!/usr/bin/env bash
# Write the desktop updater manifest (`latest.json`) from the signed bundles.
#
#   packaging/scripts/generate-latest-json.sh --version 1.2.0 --dist dist \
#     --base-url https://github.com/chark1es/h4rn/releases/download/v1.2.0 \
#     --out dist/latest.json
#
# Each desktop job used to read, extend and re-upload `latest.json` itself
# (tauri-action's includeUpdaterJson). With macOS split into two jobs that
# finish at about the same time, two read-modify-write cycles can overlap and
# drop an architecture. The publish job instead writes the manifest once, from
# every `.sig` in the artifact directory, in the format tauri-action writes:
# the `<os>-<arch>` key the updater has always read plus the
# `<os>-<arch>-<installer>` keys. It fails when a platform is missing, so a
# release can never strand one architecture's installs.
set -euo pipefail

VERSION=""
DIST=""
BASE_URL=""
OUT=""
REQUIRE="darwin-aarch64 darwin-x86_64 windows-x86_64 linux-x86_64"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="${2:?}"; shift 2 ;;
    --dist) DIST="${2:?}"; shift 2 ;;
    --base-url) BASE_URL="${2:?}"; shift 2 ;;
    --out) OUT="${2:?}"; shift 2 ;;
    --require) REQUIRE="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

[[ -n "${VERSION}" && -n "${DIST}" && -n "${BASE_URL}" && -n "${OUT}" ]] || {
  printf 'error: --version, --dist, --base-url and --out are required\n' >&2
  exit 2
}
[[ -d "${DIST}" ]] || {
  printf 'error: artifact directory %s does not exist\n' "${DIST}" >&2
  exit 2
}

python3 - "${VERSION}" "${DIST}" "${BASE_URL%/}" "${OUT}" "${REQUIRE}" <<'PY'
import datetime
import json
import pathlib
import re
import sys

version, dist, base_url, out, require = sys.argv[1:]
dist = pathlib.Path(dist)

ARCH = {"x64": "x86_64", "amd64": "x86_64", "x86_64": "x86_64",
        "aarch64": "aarch64", "arm64": "aarch64", "universal": "universal"}

# (pattern over the signature file name, os, installer). The bundle name is
# the signature name without `.sig`.
RULES = [
    (r"_(?P<arch>aarch64|x64|universal)\.app\.tar\.gz\.sig$", "darwin", "app"),
    (r"_(?P<arch>x64|arm64)_[A-Za-z-]+\.msi\.sig$", "windows", "msi"),
    (r"_(?P<arch>x64|arm64)-setup\.exe\.sig$", "windows", "nsis"),
    (r"_(?P<arch>amd64|aarch64)\.AppImage\.sig$", "linux", "appimage"),
    (r"_(?P<arch>amd64|arm64)\.deb\.sig$", "linux", "deb"),
    (r"\.(?P<arch>x86_64|aarch64)\.rpm\.sig$", "linux", "rpm"),
]
# Which installer the plain `<os>-<arch>` key points at, as tauri-action
# chooses it (AppImage on Linux, MSI over NSIS on Windows).
PRIMARY = {"darwin": ["app"], "windows": ["msi", "nsis"], "linux": ["appimage", "deb", "rpm"]}

found = {}
for sig in sorted(dist.rglob("*.sig")):
    for pattern, os_name, installer in RULES:
        match = re.search(pattern, sig.name)
        if not match:
            continue
        bundle = sig.with_name(sig.name[: -len(".sig")])
        if not bundle.is_file():
            raise SystemExit(f"error: {sig} has no bundle beside it ({bundle.name})")
        entry = {
            "signature": sig.read_text(encoding="utf-8"),
            "url": f"{base_url}/{bundle.name}",
        }
        arch = ARCH[match.group("arch")]
        archs = ["aarch64", "x86_64"] if arch == "universal" else [arch]
        for target_arch in archs:
            key = (os_name, target_arch, installer)
            # A native build wins over the universal fallback.
            if key in found and arch == "universal":
                continue
            if key in found and not found[key][1]:
                raise SystemExit(f"error: two {os_name}-{target_arch}-{installer} bundles in {dist}")
            found[key] = (entry, arch == "universal")
        break

platforms = {}
for (os_name, arch, installer), (entry, _) in sorted(found.items()):
    platforms[f"{os_name}-{arch}-{installer}"] = entry
for os_name, installers in PRIMARY.items():
    for arch in ("aarch64", "x86_64"):
        for installer in installers:
            if (os_name, arch, installer) in found:
                platforms[f"{os_name}-{arch}"] = found[(os_name, arch, installer)][0]
                break

missing = [name for name in require.split() if name not in platforms]
if missing:
    raise SystemExit(f"error: no signed bundle for {', '.join(missing)} under {dist}")

manifest = {
    "version": version,
    "notes": "",
    "pub_date": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    "platforms": dict(sorted(platforms.items())),
}
pathlib.Path(out).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
for name, entry in manifest["platforms"].items():
    print(f"{name}: {entry['url']}")
print(f"wrote {out}")
PY
