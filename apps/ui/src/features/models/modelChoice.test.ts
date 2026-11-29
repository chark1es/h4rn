import { describe, expect, it } from "vitest";

import type { HarnessModel } from "@/gen";

import {
  choiceForCatalog,
  choiceForTarget,
  NO_CHOICE,
  pickModel,
  preferredModel,
} from "./modelChoice";

function model(id: string, isDefault = false): HarnessModel {
  return { id, display_name: null, description: null, is_default: isDefault, efforts: [] };
}

describe("new-thread model choice", () => {
  it("starts on the harness's own default", () => {
    const models = [model("model-a"), model("model-b", true), model("model-c")];
    expect(choiceForTarget(models)).toEqual({ model: "model-b", picked: false });
  });

  it("starts a native list on its default alias, not a concrete model", () => {
    const models = [
      { ...model("default", true), display_name: "Default (Model C)" },
      model("model-c"),
      model("model-d"),
    ];
    expect(choiceForTarget(models)).toEqual({ model: "default", picked: false });
  });

  it("falls back to the first detected model (a proxy list has no alias)", () => {
    expect(preferredModel([model("proxy-a"), model("proxy-b")])).toBe("proxy-a");
  });

  it("stays empty while nothing is detected, so Start stays disabled", () => {
    expect(choiceForTarget([])).toEqual(NO_CHOICE);
    expect(choiceForCatalog(NO_CHOICE, [])).toBe(NO_CHOICE);
  });

  it("adopts the list when it arrives after the form opened", () => {
    const arrived = choiceForCatalog(NO_CHOICE, [model("model-a"), model("default", true)]);
    expect(arrived).toEqual({ model: "default", picked: false });
    // An unchanged list keeps the same object (no re-render churn).
    expect(choiceForCatalog(arrived, [model("model-a"), model("default", true)])).toBe(arrived);
  });

  it("never overwrites the person's choice with a later catalogue", () => {
    const picked = pickModel("model-c");
    expect(picked).toEqual({ model: "model-c", picked: true });
    expect(choiceForCatalog(picked, [model("default", true)])).toBe(picked);
    expect(choiceForCatalog(picked, [])).toBe(picked);
    // Clearing the field is a choice too: it is not refilled under the cursor.
    const cleared = pickModel("");
    expect(choiceForCatalog(cleared, [model("default", true)])).toBe(cleared);
  });

  it("starts over when the host or harness changes", () => {
    expect(choiceForTarget([model("default", true)])).toEqual({
      model: "default",
      picked: false,
    });
    expect(choiceForTarget([])).toEqual(NO_CHOICE);
  });

  it("starts on an inherited model as if it were chosen", () => {
    const inherited = choiceForTarget([model("default", true)], "parent-model");
    expect(inherited).toEqual({ model: "parent-model", picked: true });
    expect(choiceForCatalog(inherited, [model("other", true)])).toBe(inherited);
    expect(choiceForTarget([model("default", true)], null)).toEqual({
      model: "default",
      picked: false,
    });
  });

  it("follows the default when the list changes before the person picks", () => {
    const first = choiceForCatalog(NO_CHOICE, [model("proxy-a")]);
    const moved = choiceForCatalog(first, [model("default", true), model("proxy-a")]);
    expect(moved).toEqual({ model: "default", picked: false });
  });
});
