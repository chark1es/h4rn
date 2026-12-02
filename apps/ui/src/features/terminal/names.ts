/**
 * The short name a terminal tab shows for a shell executable: its file name,
 * for `/` and `\` paths alike, without a trailing `.exe`. `/bin/zsh` reads
 * `zsh` and `C:\WINDOWS\system32\cmd.exe` reads `cmd`.
 */
export function shellName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const name = base.replace(/\.exe$/i, "");
  return name || trimmed;
}

/**
 * A working directory with the home folder collapsed to `~`: `/home/<name>`,
 * `/Users/<name>` and `C:\Users\<name>` (any drive, either slash).
 */
export function shortPath(path: string): string {
  return path
    .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~");
}
