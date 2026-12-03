; rein's NSIS installer hooks (ADR-066).
;
; h4rn 1.x was installed by an NSIS installer of its own: product "h4rn",
; `%LOCALAPPDATA%\h4rn` (or the per-machine folder), uninstall key
; `...\Uninstall\h4rn`. rein is a different product name, so its installer
; would otherwise sit beside h4rn instead of replacing it. When an h4rn 1.x
; install is found:
;
; - Which install is trusted depends on how this installer runs. Unelevated,
;   only the per-user entry (HKCU) is used: its uninstaller runs with the
;   same rights as the user who could have written that entry. Elevated, only
;   the per-machine entry (HKLM, writable by administrators only) is used, and
;   only when its folder is under Program Files: an elevated installer never
;   runs a program a user-writable HKCU value points at. The entry must also
;   name h4rn's own `uninstall.exe` inside its recorded install folder, next
;   to `h4rn.exe`. Anything else leaves h4rn installed (removable from
;   Settings > Apps).
; - PREINSTALL turns update mode off for this run, so rein gets its Start
;   menu and desktop shortcuts even when h4rn's updater started this
;   installer with /UPDATE (update mode skips shortcuts, and h4rn's uninstaller
;   removes h4rn's). It also notes whether h4rn starts at login: h4rn's
;   uninstaller deletes that `Run` value.
; - POSTINSTALL runs h4rn's uninstaller silently. A silent Tauri uninstaller
;   never ticks "delete app data", so `%APPDATA%\dev.h4rn.desktop` and
;   `%LOCALAPPDATA%\dev.h4rn.desktop` (settings and WebView storage) stay for
;   rein to carry over on its first start, and it only removes the h4rn://
;   handler while that still points at h4rn.exe (rein registered it for
;   rein.exe just before). When h4rn started at login, it then records that
;   under `HKCU\Software\rein\Migration` (`h4rnLoginItem`); rein turns its own
;   login item on at first start and clears the record.

Var LegacyH4rnUninstaller
Var LegacyH4rnDir
Var LegacyH4rnRun
Var ReinHookTmp
Var ReinHookLen

; Sets $ReinHookTmp to 1 when ${PATH} is a folder inside ${ROOT}, else 0.
!macro REIN_PATH_UNDER PATH ROOT
  StrCpy $ReinHookTmp 0
  StrLen $ReinHookLen "${ROOT}"
  ${If} $ReinHookLen > 0
    StrCpy $0 "${PATH}" $ReinHookLen
    ; NSIS compares strings case-insensitively, like Windows paths.
    ${If} $0 == "${ROOT}"
      StrCpy $0 "${PATH}" 1 $ReinHookLen
      ${If} $0 == "\"
        StrCpy $ReinHookTmp 1
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro REIN_FIND_LEGACY_H4RN ROOT
  ReadRegStr $0 ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\h4rn" "UninstallString"
  ReadRegStr $1 ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\h4rn" "InstallLocation"
  ; Both values are written quoted.
  ${WordReplace} $0 '"' "" "+" $0
  ${WordReplace} $1 '"' "" "+" $1
  ; Only h4rn's own uninstaller, in the folder the entry records, next to
  ; h4rn.exe, and never this installer's own folder.
  ${If} $0 != ""
  ${AndIf} $1 != ""
  ${AndIf} $0 == "$1\uninstall.exe"
  ${AndIf} $1 != $INSTDIR
  ${AndIf} ${FileExists} "$1\uninstall.exe"
  ${AndIf} ${FileExists} "$1\h4rn.exe"
    StrCpy $LegacyH4rnUninstaller $0
    StrCpy $LegacyH4rnDir $1
  ${ElseIf} $0 != ""
    DetailPrint "Leaving h4rn 1.x installed: its uninstall entry does not name its own uninstaller"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $LegacyH4rnUninstaller ""
  StrCpy $LegacyH4rnDir ""
  StrCpy $LegacyH4rnRun ""
  UserInfo::GetAccountType
  Pop $2
  ${If} $2 == "Admin"
    ; Elevated: the machine-wide install only, and only under Program Files.
    !insertmacro REIN_FIND_LEGACY_H4RN HKLM
    ${If} $LegacyH4rnDir != ""
      !insertmacro REIN_PATH_UNDER $LegacyH4rnDir $PROGRAMFILES64
      StrCpy $3 $ReinHookTmp
      !insertmacro REIN_PATH_UNDER $LegacyH4rnDir $PROGRAMFILES
      ${If} $3 == 0
      ${AndIf} $ReinHookTmp == 0
        DetailPrint "Leaving h4rn 1.x installed: $LegacyH4rnDir is not under Program Files"
        StrCpy $LegacyH4rnUninstaller ""
        StrCpy $LegacyH4rnDir ""
      ${EndIf}
    ${EndIf}
  ${Else}
    ; Unelevated: the per-user install only.
    !insertmacro REIN_FIND_LEGACY_H4RN HKCU
  ${EndIf}
  ${If} $LegacyH4rnUninstaller != ""
    DetailPrint "Replacing h4rn 1.x at $LegacyH4rnDir"
    StrCpy $UpdateMode 0
    ReadRegStr $LegacyH4rnRun HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "h4rn"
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
    ; h4rn's uninstaller removed its Run value; rein carries it over.
    ${If} $LegacyH4rnRun != ""
      WriteRegStr HKCU "Software\rein\Migration" "h4rnLoginItem" "$LegacyH4rnRun"
    ${EndIf}
  ${EndIf}
!macroend
