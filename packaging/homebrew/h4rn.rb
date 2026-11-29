# h4rn Homebrew cask (template).
#
# `packaging/scripts/update-manifests.sh` fills the version and the checksums
# of the two per-architecture DMGs (`h4rn_<version>_aarch64.dmg` and
# `h4rn_<version>_x64.dmg`) and writes `packaging-out/homebrew/h4rn.rb`; submit
# that file to the tap (or a homebrew-cask PR) by hand.
cask "h4rn" do
  arch arm: "aarch64", intel: "x64"

  version "__VERSION__"
  sha256 arm:   "__DMG_SHA256_AARCH64__",
         intel: "__DMG_SHA256_X64__"

  url "https://github.com/chark1es/h4rn/releases/download/v#{version}/h4rn_#{version}_#{arch}.dmg",
      verified: "github.com/chark1es/h4rn/"
  name "h4rn"
  desc "Quiet-native orchestration for local coding agents"
  homepage "https://github.com/chark1es/h4rn"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :big_sur"

  app "h4rn.app"

  zap trash: [
    "~/Library/Application Support/dev.h4rn.desktop",
    "~/Library/Caches/dev.h4rn.desktop",
    "~/Library/Logs/dev.h4rn.desktop",
    "~/Library/Preferences/dev.h4rn.desktop.plist",
    "~/Library/Saved Application State/dev.h4rn.desktop.savedState",
  ]
end
