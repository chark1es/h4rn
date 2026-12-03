import { describe, expect, it } from "vitest";

import { shellName, shortPath } from "./names";

describe("shellName", () => {
  it.each([
    ["/bin/zsh", "zsh"],
    ["C:\\WINDOWS\\system32\\cmd.exe", "cmd"],
    ["pwsh.exe", "pwsh"],
    ["/usr/local/bin/fish", "fish"],
    ["C:/Program Files/PowerShell/7/pwsh.EXE", "pwsh"],
    ["bash", "bash"],
    ["/bin/zsh/", "zsh"],
  ])("%s reads %s", (path, name) => {
    expect(shellName(path)).toBe(name);
  });
});

describe("shortPath", () => {
  it.each([
    ["/home/ada/code/rein", "~/code/rein"],
    ["/Users/ada", "~"],
    ["C:\\Users\\Ada\\code", "~\\code"],
    ["d:/users/ada/src", "~/src"],
    ["/srv/home/ada", "/srv/home/ada"],
    ["C:\\Windows\\System32", "C:\\Windows\\System32"],
  ])("%s reads %s", (path, short) => {
    expect(shortPath(path)).toBe(short);
  });
});
