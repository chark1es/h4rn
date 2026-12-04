import { useState } from "react";

import type { HarnessKind, HarnessModel } from "@/gen";

import { useHarnessModels } from "./modelStore";

/**
 * The model a new-thread form will start with.
 *
 * The form starts on the harness's own default (the `default` alias a native
 * list starts with: no model is passed, so the harness's own configuration
 * decides), else the first detected model (a proxy catalogue has no alias),
 * and follows the detected list until the person picks or types a model. From
 * then on their choice stands until the host or harness changes. With nothing
 * detected the field stays empty and the form cannot start. rein never
 * hard-codes a model.
 */
export type ModelChoice = {
  /** The model id the form would start the thread with; "" when none. */
  model: string;
  /** The person chose `model` themselves. */
  picked: boolean;
};

export const NO_CHOICE: ModelChoice = { model: "", picked: false };

/** The harness's own default, else the first listed model, else nothing. */
export function preferredModel(models: readonly HarnessModel[]): string {
  return (models.find((model) => model.is_default) ?? models[0])?.id ?? "";
}

/**
 * A new host or harness: start over on that harness's preferred model, or on
 * `inherited` (a parent thread's model on the same harness), which stands as
 * if the person had chosen it.
 */
export function choiceForTarget(
  models: readonly HarnessModel[],
  inherited?: string | null,
): ModelChoice {
  if (inherited) return pickModel(inherited);
  return { model: preferredModel(models), picked: false };
}

/** The detected list changed: follow it unless the person already chose. */
export function choiceForCatalog(
  choice: ModelChoice,
  models: readonly HarnessModel[],
): ModelChoice {
  if (choice.picked) return choice;
  const model = preferredModel(models);
  return model === choice.model ? choice : { model, picked: false };
}

/**
 * The person picked or typed a model. Even a cleared field is theirs: a later
 * catalogue never refills it under their cursor, and Start stays disabled
 * until they choose again.
 */
export function pickModel(model: string): ModelChoice {
  return { model, picked: true };
}

/**
 * The form state for one picker. `target` names everything that resets the
 * choice (host, harness, agent, a dialog reopening); a new value starts over,
 * on `inherited` when one is given.
 *
 * The choice is derived while rendering (React's "adjust state when a prop
 * changes" pattern), so a new harness never renders with the old one's model.
 */
export function useModelChoice(
  harness: HarnessKind,
  agentId: string | null,
  target: string,
  inherited?: string | null,
): {
  model: string;
  picked: boolean;
  /**
   * Chooses `model`. With `forTarget` the choice is held for that target
   * instead (a harness picked together with its model), so the reset the new
   * target brings does not throw the pick away.
   */
  pick: (model: string, forTarget?: string) => void;
} {
  const models = useHarnessModels(harness, agentId);
  const [held, setHeld] = useState(() => ({
    target,
    choice: choiceForTarget(models, inherited),
  }));

  let current = held;
  if (held.target !== target) {
    current = { target, choice: choiceForTarget(models, inherited) };
  } else {
    const next = choiceForCatalog(held.choice, models);
    if (next !== held.choice) current = { target, choice: next };
  }
  if (current !== held) setHeld(current);

  return {
    model: current.choice.model,
    picked: current.choice.picked,
    pick: (model, forTarget) => setHeld({ target: forTarget ?? target, choice: pickModel(model) }),
  };
}
