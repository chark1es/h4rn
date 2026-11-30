# h4rn logo

Three shapes: blue `#1658EE`, orange `#F76515` and graphite `#111828`. On a dark
background the graphite shape turns white.

| File | Use |
| --- | --- |
| `logo.svg` | The mark on light backgrounds. |
| `logo-on-dark.svg` | The mark on dark backgrounds (white instead of graphite). |
| `app-icon.svg` | Desktop app icon: the mark, white third shape, on a rounded `#0D1017` tile. |
| `app-icon-full-bleed.svg` | Mobile app icon: a square tile with no corners, which iOS and Android mask themselves. |

The web favicon (`apps/ui/public/favicon.svg`) switches the graphite shape to
white with `prefers-color-scheme: dark`.

## Regenerating the platform icons

Render the SVG to a 1024×1024 PNG, then run Tauri's icon generator:

```sh
bunx @tauri-apps/cli icon app-icon-1024.png -o /tmp/h4rn-icons
```

- Desktop: copy `32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.png`,
  `icon.icns` and `icon.ico` (from `app-icon.svg`) into
  `apps/desktop/src-tauri/icons/` and `apps/mobile/src-tauri/icons/`.
- Mobile (from `app-icon-full-bleed.svg`): copy `ios/*` into
  `apps/mobile/src-tauri/icons/ios/`, and `android/mipmap-*` into
  `apps/mobile/native/android/app/src/main/res/`.
- The Android notification icon `drawable-*/ic_stat_h4rn.png` is the mark in
  plain white on a transparent background, at 24, 36, 48, 72 and 96 px.
