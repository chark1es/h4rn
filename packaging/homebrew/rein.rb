# rein Homebrew cask (template).
#
# `packaging/scripts/update-manifests.sh` fills the version and the checksums
# of the two per-architecture DMGs (`rein_<version>_aarch64.dmg` and
# `rein_<version>_x64.dmg`) and writes `packaging-out/homebrew/rein.rb`; submit
# that file to the tap (or a homebrew-cask PR) by hand.
cask "rein" do
  arch arm: "aarch64", intel: "x64"

  version "__VERSION__"
  sha256 arm:   "__DMG_SHA256_AARCH64__",
         intel: "__DMG_SHA256_X64__"

  url "https://github.com/chark1es/rein/releases/download/v#{version}/rein_#{version}_#{arch}.dmg",
      verified: "github.com/chark1es/rein/"
  name "rein"
  desc "Quiet-native orchestration for local coding agents"
  homepage "https://github.com/chark1es/rein"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :big_sur"
  # rein was the `h4rn` cask up to 1.3 (ADR-066). Uninstall that one first,
  # without --zap, so rein.app is the only copy and your data stays.
  conflicts_with cask: "h4rn"

  app "rein.app"

  caveats <<~EOS
    rein was called h4rn up to 1.3. If the h4rn cask is installed, run
      brew uninstall --cask h4rn
    first (not --zap): rein carries h4rn's settings and paired hosts over on
    its first start.
  EOS

  zap trash: [
    "~/Library/Application Support/dev.rein.desktop",
    "~/Library/Caches/dev.rein.desktop",
    "~/Library/Logs/dev.rein.desktop",
    "~/Library/Preferences/dev.rein.desktop.plist",
    "~/Library/Saved Application State/dev.rein.desktop.savedState",
  ]
end
