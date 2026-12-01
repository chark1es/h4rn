/**
 * The desktop shell's startup switches and its Quit, as the view sees them.
 *
 * "Open at login" is the autostart plugin's own OS registration. "Keep running
 * in tray" lives in the shell (`apps/desktop/src-tauri/src/settings.rs`)
 * because the window's close handler has to know it before the UI loads.
 * Closing the window never quits h4rn; quitting is `quit()`, the tray menu or
 * the macOS app menu. The browser and mobile builds have none of this, so the
 * bridge is `null` there.
 */

import { useEffect } from "react";
import { commandForBinding, eventKey, isApplePlatform } from "@/lib/keybindings";
import { secretShell } from "@/lib/platform/secrets";
import { tauriInternals } from "@/lib/platform/tauri";

/**
 * Where closing the window puts it while h4rn keeps running: hidden to the
 * tray, hidden to the macOS Dock, or minimized to the taskbar or window list.
 */
export type CloseTarget = "tray" | "dock" | "taskbar";

export type ShellSettings = {
  keep_in_tray: boolean;
  /**
   * Whether the shell actually created its tray icon. Without one the tray
   * switch is not offered, and closing the window minimizes it instead.
   */
  tray_available: boolean;
  /** Where closing the window puts it now, as the shell decides it. */
  close_target: CloseTarget;
};

export type DesktopShellBridge = {
  autostartEnabled(): Promise<boolean>;
  setAutostart(enabled: boolean): Promise<void>;
  shellSettings(): Promise<ShellSettings>;
  setKeepInTray(enabled: boolean): Promise<ShellSettings>;
  /** Quits h4rn: the shell stops the daemon it started, then exits. */
  quit(): Promise<void>;
};

/** The desktop shell bridge, or `null` in the browser and on mobile. */
export function desktopShellBridge(): DesktopShellBridge | null {
  if (typeof window === "undefined" || secretShell() !== "desktop") return null;
  const shell = tauriInternals();
  if (!shell) return null;
  return {
    autostartEnabled: () => shell.invoke<boolean>("plugin:autostart|is_enabled"),
    setAutostart: async (enabled) => {
      await shell.invoke(`plugin:autostart|${enabled ? "enable" : "disable"}`);
    },
    shellSettings: () => shell.invoke<ShellSettings>("shell_settings"),
    setKeepInTray: (enabled) => shell.invoke<ShellSettings>("shell_set_keep_in_tray", { enabled }),
    quit: async () => {
      await shell.invoke("shell_quit");
    },
  };
}

/** The quit shortcut's binding, shown in Settings beside the Quit button. */
export const QUIT_BINDING = "mod+q";

/**
 * Whether a key press is the desktop app's quit shortcut that the view must
 * carry itself: Ctrl+Q on Windows and Linux, which have no app menu. On macOS
 * the app menu's own Cmd+Q does it. A key the terminal already took (xterm
 * sends Ctrl+Q to the shell and cancels it) or a binding a person gave to a
 * command is left alone.
 */
export function isQuitShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "defaultPrevented" | "repeat"
  >,
  apple = isApplePlatform,
): boolean {
  if (apple || event.defaultPrevented || event.repeat) return false;
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (eventKey(event) !== "q") return false;
  return commandForBinding(QUIT_BINDING) === null;
}

/** Quits on Ctrl+Q in the Windows and Linux desktop app; nothing elsewhere. */
export function useDesktopQuitShortcut(): void {
  useEffect(() => {
    const shell = desktopShellBridge();
    if (!shell || isApplePlatform) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isQuitShortcut(event)) return;
      event.preventDefault();
      void shell.quit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
