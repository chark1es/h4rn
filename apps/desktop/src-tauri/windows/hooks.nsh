; rein's NSIS installer hooks (ADR-066).
;
; h4rn 1.x was installed by an NSIS installer of its own: product "h4rn",
; `%LOCALAPPDATA%\h4rn` (or the per-machine folder), uninstall key
; `...\Uninstall\h4rn`. rein is a different product name, so its installer
; would otherwise sit beside h4rn instead of replacing it. When an h4rn 1.x
; install is found:
;
; - PREINSTALL turns update mode off for this run, so rein gets its Start
;   menu and desktop shortcuts even when h4rn's updater started this
;   installer with /UPDATE (update mode skips shortcuts, and h4rn's uninstaller
;   removes h4rn's).
; - POSTINSTALL runs h4rn's uninstaller silently. A silent Tauri uninstaller
;   never ticks "delete app data", so `%APPDATA%\dev.h4rn.desktop` and
;   `%LOCALAPPDATA%\dev.h4rn.desktop` (settings and WebView storage) stay for
;   rein to carry over on its first start, and it only removes the h4rn://
;   handler while that still points at h4rn.exe (rein registered it for
;   rein.exe just before). It also removes h4rn's Run entry; rein turns its
;   own on at first start when h4rn's was there.

Var LegacyH4rnUninstaller
Var LegacyH4rnDir

!macro REIN_FIND_LEGACY_H4RN ROOT
  ${If} $LegacyH4rnUninstaller == ""
    ReadRegStr $0 ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\h4rn" "UninstallString"
    ReadRegStr $1 ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\h4rn" "InstallLocation"
    ; Both values are written quoted.
    ${WordReplace} $0 '"' "" "+" $0
    ${WordReplace} $1 '"' "" "+" $1
    ${If} $0 != ""
    ${AndIf} ${FileExists} "$0"
      StrCpy $LegacyH4rnUninstaller $0
      StrCpy $LegacyH4rnDir $1
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $LegacyH4rnUninstaller ""
  StrCpy $LegacyH4rnDir ""
  !insertmacro REIN_FIND_LEGACY_H4RN HKCU
  !insertmacro REIN_FIND_LEGACY_H4RN HKLM
  ${If} $LegacyH4rnUninstaller != ""
    DetailPrint "Replacing h4rn 1.x at $LegacyH4rnDir"
    StrCpy $UpdateMode 0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $LegacyH4rnUninstaller != ""
    ; `_?=` runs the uninstaller in place, so ExecWait really waits for it.
    ExecWait '"$LegacyH4rnUninstaller" /S _?=$LegacyH4rnDir' $0
    DetailPrint "h4rn 1.x uninstaller finished with $0"
    ; In-place uninstallers cannot delete themselves.
    Delete "$LegacyH4rnUninstaller"
    RMDir "$LegacyH4rnDir"
  ${EndIf}
!macroend
