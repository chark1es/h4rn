import { describe, expect, it } from "vitest";

import type { HarnessModel } from "@/gen";
import { delegateModel } from "./DelegateDialog";

const listed = (...ids: string[]): HarnessModel[] =>
  ids.map((id, index) => ({
    id,
    display_name: null,
    description: null,
    is_default: index === 0 && id === "default",
    efforts: [],
  }));

describe("delegateModel", () => {
  it("keeps the parent's model when the child keeps the parent's harness", () => {
    expect(delegateModel({ harness: "opencode", model: "provider/one" }, "opencode", [])).toBe(
      "provider/one",
    );
  });

  it("starts on the other harness's own default when the parent runs an ACP agent", () => {
    const model = delegateModel(
      { harness: "acp", model: "agent-only-model" },
      "claude_code",
      listed("default", "model-a"),
    );
    expect(model).toBe("default");
  });

  it("never carries a model across harnesses, and names none of its own", () => {
    for (const harness of ["claude_code", "codex", "opencode", "antigravity"] as const) {
      expect(delegateModel({ harness: "acp", model: "x" }, harness, listed("default", "m"))).toBe(
        "default",
      );
      // A proxy-routed list has no alias: the first listed model.
      expect(delegateModel({ harness: "acp", model: "x" }, harness, listed("p1", "p2"))).toBe("p1");
      // Nothing detected yet: the field starts empty, not on a guess.
      expect(delegateModel({ harness: "acp", model: "x" }, harness, [])).toBe("");
    }
  });
});
