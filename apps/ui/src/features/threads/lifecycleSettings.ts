/**
 * The machine-wide auto-settle rules (ADR-056), as Settings → Threads shows
 * them: settle after 1 to 90 inactive days or Never, settle on a merged pull
 * request, and keep threads with a pull request.
 *
 * The daemon owns and enforces them, and its sweep runs while every app is
 * closed, so this store only mirrors its answer. A daemon older than ADR-056
 * has none of this; the page says to update h4rn on that machine instead.
 */

import { useSyncExternalStore } from "react";

import type { ProtoError, ThreadLifecycleSettings } from "@/gen";
import { errorWords, toProtoError } from "@/lib/client/errors";
import { i18n } from "@/lib/i18n";
import { getClient, pushToast } from "@/lib/store/appStore";

/** T3's bounds for the inactivity window. */
export const AUTO_SETTLE_MIN_DAYS = 1;
export const AUTO_SETTLE_MAX_DAYS = 90;
/** What turning the switch back on restores (T3's default). */
export const AUTO_SETTLE_DEFAULT_DAYS = 7;

export type LifecycleSettingsState = {
  /** The saved settings; `null` until the daemon has answered. */
  settings: ThreadLifecycleSettings | null;
  loading: boolean;
  saving: boolean;
  error: ProtoError | null;
};

const initialState: LifecycleSettingsState = {
  settings: null,
  loading: false,
  saving: false,
  error: null,
};

let state: LifecycleSettingsState = initialState;
const listeners = new Set<() => void>();

function update(patch: Partial<LifecycleSettingsState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function getLifecycleSettingsState(): LifecycleSettingsState {
  return state;
}

export function useLifecycleSettings(): LifecycleSettingsState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getLifecycleSettingsState,
    getLifecycleSettingsState,
  );
}

/** Clears the store between tests. */
export function resetLifecycleSettingsForTests(): void {
  state = initialState;
  listeners.clear();
}

/** Keeps a typed day count inside T3's 1–90 range; anything else is not a day count. */
export function clampAutoSettleDays(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const days = Math.round(value);
  if (days < AUTO_SETTLE_MIN_DAYS || days > AUTO_SETTLE_MAX_DAYS) return null;
  return days;
}

/** Reads the machine's settings. */
export async function loadLifecycleSettings(): Promise<void> {
  if (state.loading) return;
  update({ loading: true });
  try {
    const response = await getClient().request({ type: "get_thread_lifecycle_settings" });
    update({
      loading: false,
      error: null,
      ...(response.type === "thread_lifecycle_settings" ? { settings: response.settings } : {}),
    });
  } catch (error) {
    update({ loading: false, error: toProtoError(error) });
  }
}

/** Saves a change; the daemon answers with what it stored, which the page then shows. */
export async function saveLifecycleSettings(
  patch: Partial<ThreadLifecycleSettings>,
): Promise<boolean> {
  const current = state.settings;
  if (!current) return false;
  const next: ThreadLifecycleSettings = { ...current, ...patch };
  update({ saving: true, error: null, settings: next });
  try {
    const response = await getClient().request({
      type: "set_thread_lifecycle_settings",
      settings: next,
    });
    if (response.type === "thread_lifecycle_settings") {
      update({ saving: false, settings: response.settings });
      return true;
    }
    update({ saving: false, settings: current });
    return false;
  } catch (error) {
    const proto = toProtoError(error);
    update({ saving: false, error: proto, settings: current });
    pushToast({
      variant: "error",
      title: i18n.t("settings:threads.autoSettle.failed"),
      description: errorWords(proto).message,
    });
    return false;
  }
}
