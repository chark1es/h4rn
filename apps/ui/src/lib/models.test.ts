import { describe, expect, it } from "vitest";

import type { HarnessKind } from "@/gen";

import { detectedHarnesses } from "./models";

const ALL: HarnessKind[] = ["claude_code", "codex", "opencode", "antigravity"];

describe("detectedHarnesses", () => {
  it("offers nothing until detection answers", () => {
    expect(detectedHarnesses(ALL, null, undefined)).toEqual([]);
    expect(detectedHarnesses(ALL, null, ALL)).toEqual([]);
  });

  it("offers only installed harnesses", () => {
    expect(detectedHarnesses(ALL, ["codex", "opencode"], undefined)).toEqual(["codex", "opencode"]);
    expect(detectedHarnesses(ALL, [], undefined)).toEqual([]);
  });

  it("also needs the host to list a harness when it lists any", () => {
    expect(detectedHarnesses(ALL, ["claude_code", "codex"], ["codex"])).toEqual(["codex"]);
    expect(detectedHarnesses(ALL, ["claude_code", "codex"], [])).toEqual(["claude_code", "codex"]);
  });
});
