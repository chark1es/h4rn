import { describe, expect, it } from "vitest";

import { i18n } from "@/lib/i18n";
import { localizeThreadError } from "./threadErrors";

const t = i18n.getFixedT("en", "thread");

describe("localizeThreadError", () => {
  it("translates a routed thread with no model", () => {
    const localized = localizeThreadError(
      "This harness now routes through Team proxy; choose one of its models",
      "Pick a model from the thread's model picker, then send again",
      t,
    );
    expect(localized.message).toBe(
      "This harness now routes through Team proxy; choose one of its models.",
    );
    expect(localized.hint).toBe("Pick a model from the thread's model picker, then send again.");
  });

  it("passes any other row through", () => {
    expect(localizeThreadError("Claude Code transport failed: boom", null, t)).toEqual({
      message: "Claude Code transport failed: boom",
      hint: null,
    });
  });
});
