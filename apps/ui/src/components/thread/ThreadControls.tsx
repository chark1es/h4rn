import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useHarnesses } from "@/features/harnesses/harnessStore";
import { ModelStatus } from "@/features/models/ModelField";
import { type ModelPickerGroup, modelOptions } from "@/features/models/ModelPicker";
import { ModelSelector } from "@/features/models/ModelSelector";
import { detectedModel, useHarnessModels } from "@/features/models/modelStore";
import { proxyModelsFor, useProxyCatalog } from "@/features/proxy/proxyStore";
import { useThreadSettings } from "@/features/threads/settings";
import type { ThreadSummary } from "@/gen";
import { threadHarnessLabel } from "@/lib/entities";
import {
  setThreadFast,
  setThreadModel,
  setThreadReasoningEffort,
  setThreadRuntimeMode,
} from "@/lib/store/appStore";
import {
  isDefaultModelChoice,
  modelEffortsOf,
  reportedEfforts,
  threadEffortChoices,
  threadFastSupported,
  threadModeChoices,
  threadModelChoices,
} from "@/lib/threadControls";

import { PermissionPicker } from "./PermissionPicker";

/**
 * The thread's controls in the composer footer: the model picker (T3 Code's
 * panel, with the model, its reasoning level and the speed tier) and the
 * permission mode. Each offers only what the harness really does; a change
 * applies to the next turn. The harness itself changes from the header's
 * switch, so the picker's rail holds only the thread's own.
 *
 * A harness without a real effort control or fast tier shows no control for
 * it, an ACP agent shows only the modes it advertised, and Fast follows the
 * thread's current model: a model with no tier, or one nothing has described,
 * hides the row unless Fast is already on, so it can be turned off.
 */
export function ThreadControls({ summary }: { summary: ThreadSummary }) {
  const { t } = useTranslation(["composer", "common"]);
  useProxyCatalog();
  const agents = useHarnesses((value) => value.agents);
  const threadSettings = useThreadSettings();
  const [permissionsOpen, setPermissionsOpen] = useState(false);

  // The permission shortcut opens the permission menu on the thread in view.
  useEffect(() => {
    const handler = () => setPermissionsOpen(true);
    window.addEventListener("rein:permissions", handler);
    return () => window.removeEventListener("rein:permissions", handler);
  }, []);

  const agent = summary.agent_id
    ? agents.find((candidate) => candidate.id === summary.agent_id)
    : undefined;
  // What the harness itself listed: names for the list, and each model's own
  // effort levels before a session reports them.
  const detected = useHarnessModels(summary.harness, summary.agent_id ?? null);
  const modes = threadModeChoices(
    summary.harness,
    agent?.modes.map((mode) => mode.id),
  );
  // A configured agent's probed levels describe its default model only, so
  // they stand in only while the thread is on it and no session has reported
  // its own catalogue.
  const efforts = threadEffortChoices(
    summary.harness,
    summary.harness === "acp" ? reportedEfforts(summary) : (summary.reasoning_efforts ?? []),
    modelEffortsOf(detectedModel(detected, summary.model)),
    isDefaultModelChoice(summary.model, detected) ? agent?.efforts : undefined,
  );
  const fastOffered = threadFastSupported(summary);
  // A configured agent names its own models; proxy profiles route the built-in harnesses.
  const proxy =
    summary.harness === "acp" ? [] : proxyModelsFor(summary.harness).map((model) => model.id);
  const native = threadModelChoices(
    summary.harness,
    summary.model,
    agent?.models.map((model) => model.id) ?? [],
    [],
    summary.models ?? [],
    detected.map((model) => model.id),
  );
  const harnessName = threadHarnessLabel(summary.harness, agent?.name || summary.agent_id);
  // Grouped by where the model comes from: the harness's own list (or its
  // live session's), then models routed through a proxy profile.
  const groups: ModelPickerGroup[] = [
    { key: "harness", label: harnessName, options: modelOptions(native, detected) },
  ];
  const routed = proxy.filter((id) => !native.includes(id));
  if (routed.length > 0) {
    groups.push({ key: "proxy", label: t("controls.viaProxy"), options: modelOptions(routed, []) });
  }
  const mode = summary.runtime_mode ?? "approval_required";
  const providerKey = summary.harness === "acp" ? `acp:${summary.agent_id ?? ""}` : summary.harness;

  return (
    <div className="q-tctrls">
      <ModelSelector
        label={t("controls.model")}
        providers={[
          {
            key: providerKey,
            harness: summary.harness,
            label: harnessName,
            groups,
            status: (
              <ModelStatus
                harness={summary.harness}
                agentId={summary.agent_id ?? null}
                name={harnessName}
                value={summary.model}
              />
            ),
          },
        ]}
        provider={providerKey}
        value={summary.model}
        onPick={(_provider, model) => {
          const next = model.trim();
          if (next && next !== summary.model) void setThreadModel(summary.thread_id, next);
        }}
        efforts={efforts}
        effort={summary.reasoning_effort ?? null}
        defaultHint={t("controls.harnessDefaultHint")}
        onEffort={(effort) => void setThreadReasoningEffort(summary.thread_id, effort)}
        fast={{
          offered: fastOffered,
          value: summary.fast ?? false,
          onChange: (fast) => void setThreadFast(summary.thread_id, fast),
          note: fastOffered
            ? t("controls.fastHint")
            : summary.fast_available === false
              ? t("controls.noFastTier")
              : t("controls.unknownFastTier"),
        }}
      />
      <PermissionPicker
        modes={modes}
        value={mode}
        // Quiet unless it differs from the mode new threads start in.
        showLabel={mode !== threadSettings.defaultPermissionMode}
        open={permissionsOpen}
        onOpenChange={setPermissionsOpen}
        onChange={(next) => void setThreadRuntimeMode(summary.thread_id, next)}
      />
    </div>
  );
}
