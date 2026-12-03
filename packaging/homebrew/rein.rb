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

  app "rein.app"

  zap trash: [
    "~/Library/Application Support/dev.rein.desktop",
    "~/Library/Caches/dev.rein.desktop",
    "~/Library/Logs/dev.rein.desktop",
    "~/Library/Preferences/dev.rein.desktop.plist",
    "~/Library/Saved Application State/dev.rein.desktop.savedState",
  ]
end
